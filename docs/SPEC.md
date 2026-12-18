# Cloister 首期执行 Spec

版本 0.3 · 对应 PRD 0.3（0.2 新增 3.7 项目与任务流转、M7；0.3 按 [ADR 0008](https://github.com/yiyiSmallti/precinct-charter/blob/main/docs/adr/0008-three-tiers-and-alcove-as-ade.md) 增补 3.3、3.5、3.6、3.7、M8 和第 6 节风险，标 ADR 0008 的增补都是设计，没有实现）

## 1. 技术栈

- TS（Node 24 LTS）为主：接入层、同步、bot 宿主、组织层、企微通道、watchdog、控制台后端。Fastify 或 NestJS 之一（实现期定，倾向 Fastify + 明确分层）。
- Go：云沙盒编排（containerd 客户端库、cgroup、快照）。
- 存储：Postgres（业务与审计）、S3 兼容对象存储（MinIO 起步；文件对象、JSONL 分段、快照、SQLite 变更流）、Redis（分布式锁、每用户串行队列、长连接会话表）。
- 控制台前端：轻量 SPA（Vue 或 React，实现期定），只做管理功能。
- 部署：Docker Compose（单机）；Helm chart 二期。
- 契约：`contracts/` 下 JSON Schema + 生成的 TS 类型；Go 侧用 schema 生成或手写对应结构。

## 2. 服务划分（monorepo）

```
contracts/                 TaskSpec, Event, Snapshot, Policy, BotInstance, Lease, SyncObject, Trigger(入站), OutboxMessage, AuditRecord, GatewayContext 的 JSON Schema 与 API 表（v1 已发布，见 contracts/README.md）
fake/                      Cloister API v1 的内存假实现 + 假企微，供 Gatehouse / Dovetail 联调
services/access            企微 OAuth/扫码、加入组织、设备注册与审批、org_token、工作区密钥、策略下发、客户端长连接入口
services/sync              对象存储网关：内容寻址 put/get、JSONL 追加、快照元数据、SQLite 变更流、租约（Postgres 行 + TTL + generation 栅栏）
services/bothost           Sources、程序化过滤、BotInstance、唤醒与交付、每用户串行、Outbox 补发、总 bot 实例
services/orchestrator      Go；执行器接口、containerd 实现、任务与 daily 回合进程生命周期、快照、事件发射
services/org               目录（企微通讯录同步）、策略三级合并与版本、投递、组织知识最小实现、审计写入与查询
services/channel-wecom     企微回调校验与解密、消息入 Source、推送与卡片、确认落账、深链、群聊 Source（observe）、熔断与循环保护
services/watchdog          独立进程：Ticket 停滞、沙盒打转、健康；从 bot 变更流投影出只读的 Ticket 副本
services/project           项目、Issue、交付单、评审、看板；git 代理与 Gitea 适配（3.7）
services/gateway-policy    供 gatehouse-cloister 调用：Resolve(token) → 租户上下文；审计接收
console/                   管理台前后端
deploy/compose             单机部署；deploy/helm 二期
e2e/                       假企微适配器、假模型服务、场景脚本、报告模板
```

## 3. 关键设计

### 3.1 身份与令牌

- org_token：JWT（Ed25519），15 min 有效 + refresh；claims：org_id、org_user_id、device_id、policy_version。撤销走 refresh 黑名单。
- gateway_token：由 `services/gateway-policy` 按请求签发给 Gatehouse 侧校验（或 Gatehouse 回调 Resolve），范围含 allowed_groups、models、tokens、data_class，TTL ≤ 1 h。设备上的日常 bot 引擎另领一种（`POST /v1/access/bot-gateway-token`，API 1.5.0）：不属于任何工作区，分级固定 internal，只受 `executors.local.enabled` 约束。组织成员的 bot 工作区归组织，所以本机为主力时 bot 的模型调用也经组织网关，不用成员自己的 API。
- 策略开关的现状（服务端换令牌与网关核验时的判断）：`executors.local.enabled: false` 是总开关，工作区的 `gateway-token` 和日常 bot 的 `bot-gateway-token` 都拒绝；`workspaces.local_org_workspace.enabled: false` 只拒绝工作区的 `gateway-token`，本机日常 bot 不受影响；两者都不管云端令牌。策略的 `redaction` 和 `byo_api` 段会随 GatewayContext 下发，但 Gatehouse 现在不据此执行，脱敏按 Gatehouse 本机配置；首期策略没有模型 token 预算。运维说明见 [docs/operations.md](operations.md#策略里几项的实际效果)。
- business_token：按 scope 签发（calendar.read、docs.read:<space>、inbox.post:<user>、repo.push:<project>/<repo>、repo.pr:<project>/<repo>），TTL ≤ 1 h，由 orchestrator 在容器启动时放入包装器可读的 tmpfs，不进 env。
- 工作区密钥：每用户每组织一把 AES-256 key，随 org_token 刷新下发，版本化；撤销即停止下发。

### 3.2 同步与租约

- 对象：文件按 sha256 内容寻址，去重；会话 JSONL 按 4 MB 分段追加；快照 = 文件清单 + 分段指针 + dsh home 的 sessions 目录清单 + profile lock。
- bot 工作区：`orchestrator.sqlite` 以 SQLite session extension 或触发器表产出记录级变更流（表名 + 主键 + 操作 + 行 JSON），同步传变更流而非整库；接收端重放。历史（trigger/decision/memory）不可变，可直接并集；其余（ticket、日程、待办，以及 effect/outbox 这种“谁在跑 bot 谁去做”的工作）按激活方为准，不持有租约的一方写的作为冲突退回，带着变更流里的版本，由写入方改回自己的副本并在 Alcove 里呈现。
- 租约：Postgres `leases` 行（用户 + 资源为键），持有者 + TTL（默认 30 min，持有方心跳续租）+ generation；转移需当前持有者确认或 TTL 过期/强制回收。每次写入在同一事务里锁租约行并核对 lease_token，所以失去租约的一方连已经发出的请求也写不进去（栅栏）。这一点 Redis 锁做不到与写入同事务，故首期不用 Redis。
- 存储后端：blob 与 JSONL 分段首期写本地目录（`BlobStore`，内容寻址、校验后原子落盘），单机部署够用；接 MinIO/S3 时只换 `BlobStore` 实现，接口与元数据表不变。

### 3.3 bot 宿主

- Source 适配器接口：`ingest(raw) → Trigger[]`，`send(OutboxMessage)`；首期实现：client（长连接）、wecom、delivery（成员间投递）、task-events（orchestrator）、schedule（到点）、wecom-group（总 bot）。
- 程序化过滤：按 Source 规则与策略 admission 表；到点提醒、确认落账、投递摘要在此直接 `send`，不唤醒引擎。
- 唤醒与交付：对需要 Eval 的 Trigger，查 BotInstance：cloud 激活 → `orchestrator.ensureDailyRunner(user)` → JSON-RPC `source.deliver`；device 激活 → 经 access 的长连接转发 Alcove；离线 → 入队 + 企微提示切回。
- 每用户串行：Redis 队列 `bot:<user>`，一个消费者持锁处理。
- Outbox 补发：按 daily-tools 宿主接口 v1，引擎每次握手后重发 pending 消息，bothost 按 id 幂等处理。SQLite 由引擎独占。
- 总 bot：`org` 伪用户的 BotInstance（只有 cloud），Sources 为 wecom-group；Policy accept mode 固定 observe。

实现说明（PR 5、6）：`services/bothost` 已有云端任务部分（对外 `/v1/tasks`、租约交接、`task.event` 推送）和日常 bot 宿主部分：BotInstance 与切换、client 与 delivery 两个 Source、按激活实例串行交付（设备激活发 `bot.turn`，离线时提示并可强制切回）、Outbox 分发、按钮落账。每用户串行用 Postgres 按用户加的事务锁，不用 Redis 队列（与租约同理，状态和锁在同一个库里）。wecom 与 wecom-group 还没做。

实现说明（PR 7）：云端 daily 回合进程与 schedule。orchestrator 的 `ensureDailyRunner` 为 `POST /internal/v1/daily/{user}`，每用户一个 daily 档位沙盒；引擎经沙盒里的 unix socket（orchestrator 转发到 bothost 的 daily 宿主端口）按 daily-tools 宿主接口 v1 连回 bothost，令牌由 orchestrator 用服务令牌 HMAC 签发。唤醒走 Postgres `NOTIFY cloister_bot_wake`，由持有连接的副本交付。日程由 bothost 保存并到点触发（RRULE 子集），引擎不在也照常提醒。bot 工作区在 orchestrator 本地磁盘（`CLOISTER_BOT_DIR/<user>`）跨次保留。

实现说明（bot 工作区复制，第一阶段）：引擎用 SQLite 触发器把各表的行变更记进 `replica_log`（daily-tools 宿主接口 §4.3），bothost 在握手结果里给 `replica: {origin: bi_cloud_<user>}` 打开复制。引擎的 `replica.push` 由 bothost 以成员身份带云端持有的 bot 租约写进 sync 的变更流；云端不持有时（bot 在设备上）被退回的只记日志。引擎握手后 bothost 从它报的位置分页 `replica.apply`，第一轮最后一页带 `done`，引擎在此之前不做事。切到云端时 `activate()` 收回租约并把 `bot_daily_runners.catch_up` 置真：bothost 为追上变更流拉起回合进程，追上之前不触发这个用户的日程。从云端切走前先让在跑的引擎 `engine.idle`（推完改动再退出，20 秒为限）。bothost 自己发出的提醒（notify 不拉起引擎）在引擎收到 `schedule.fired` 之前不在变更流里，设备接手后会再发一遍；所以 `bot_schedule_fired` 里还有引擎没确认的，切走前先拉起回合进程，等它追上并收下这些（30 秒为限），再让它 `engine.idle`。设备一侧见 Dovetail cloister 与 daily 插件。第二阶段（设备离线时被强制切回云端）：以云端为准。sync 对不持有 bot 租约的写入只收历史表的插入，effect 和 outbox 也退回（否则云端回放后会把设备离线时写的回复再发一遍），每条冲突附上变更流里这条记录的最新版本 `current`；设备回来后把副本改回这个版本，设置页说明哪些没有采用。设备离线前没推出去的改动同样不采用：强制切换已经把它没关的回合交给云端重做，晚到的合并只会重复。云端替离线设备代发提醒时，云端引擎被退回的改动仍只记日志。旧引擎（不认 `replica.apply`）照旧只用本地状态。主 Session 的会话记录（dsh 会话事件）也跟着主力走：sync 给每个成员 bot 存一份只能在末尾接着写的会话日志（`/v1/sync/bot/log`，API 1.6.0），引擎每个回合结束后把新事件按段（约 1 MiB）推到日志末尾（`replica.log.push`，带 bot 租约，`offset` 必须等于日志长度），启动时在变更流追上之后读日志（`replica.log.pull`），日志比本地长就用共有的部分加日志的后段建一个新的主 Session 接着用。冲突以云端为准：日志在别处接着写过时推送不收，引擎这次运行不再推，下次启动时以日志为准。切走前的 `engine.idle` 同样等会话记录推完。

实现说明（企微通道，`services/bothost/src/wecom.ts`）：企微通道没有单独成服务，回调入口 `/v1/wecom/callback` 和发送都在 bothost 里，因为发送要和 Outbox 入库在同一个事务里排队。接法二选一：自建应用（回调地址 + HTTP 发送，需要企微认的可信域名），或智能机器人的长连接（`src/aibot.ts`，bot 宿主主动连出，收发都在一条 WebSocket 上，不需要入站地址；多副本时只有持 advisory lock 的那个连）。两种接法共用下面的入站处理、发送队列与按钮落账。

- 入站：按企微的方式验签、解密。成员单聊的文字消息成为 `wecom` Trigger，主线程是成员在客户端的 `main` 线程（PRD F8：与客户端消息同一 Thread），回复通道是企微。没加入组织的人、策略关了企微对话、非文字消息，各回一句固定说明，不产生 Trigger。单个成员每分钟超过 `WECOM_INBOUND_PER_MIN` 条的消息丢弃并提示一次（也是循环保护）。
- 出站：消息在入 Outbox 的同一事务里进 `bot_wecom_out` 队列，由发送循环按成员顺序发出；失败按指数退避重试，企微不认识的收件人直接丢弃；连续失败 `WECOM_BREAKER_THRESHOLD` 次后适配器暂停 `WECOM_BREAKER_OPEN_S` 秒（熔断）。主动推送（客户端通道上的 attention，以及没有设备在线时的 result）在发送时看策略的 `channels.proactive_push` 与 `daily_bot.proactive_push_hours`，时段外的先等着，不挡同一成员后面的回复。
- 按钮：confirm / reject / later 发成 `button_interaction` 卡片，点击后由宿主落账并把卡片按钮换成所选项；卡片发不出去（或 `WECOM_BUTTONS=off`）时退化为编号文本，成员回数字即落账。主力设备离线的提示在企微上带"切回云端"按钮，点了就是强制切回（bot 工作区租约由 bothost 代成员回收，sync 只允许这种回收把 `bot:<user>` 交给云端实例）。
- 没做：语音、图片、文件消息；按目的分类的限频（现在只有熔断和入站限流）；企微通讯录同步。真实企微上还没有跑过，群消息能否经应用回调收到取决于验证周第 7 项的结论，这里按"回调里带 `ChatId` 即群消息"处理。

实现说明（改设置要人确认）：成员的 bot 不能自己改设置或提示词。引擎只提议，把要改的内容写成一张带"确认修改 / 不改"的卡片发到成员的会话里（消息带 `settlement: "report"`）；成员在设备或企微上点了之后，bot 宿主照常落账，再用 daily-tools 宿主接口的 `action.settled` 把这次点击告诉引擎，引擎这才原样应用。握手里 `confirmSources: ["org", "wecom"]` 告诉成员的引擎哪些会话里能这样问；总 bot 不给。点击只能由消息的主人发出，引擎不在时宿主向编排器要 runner，引擎没答复就重发。`e2e/confirm.ts` 用引擎替身验宿主这一侧，`e2e/confirm-engine.ts` 用真实引擎验整条链路（含模型被带偏去提议另一项修改时，卡片如实写出真正要改的内容、成员拒绝后什么都不变）。

实现说明（本机任务改派云端，API 1.7.0，`services/bothost/src/cloudtask.ts`）：云端引擎的 `task.launch` 以 `local_task` 卡片到成员设备（1.3.0），事件带 Ticket。设备可以不在本机跑，而是在自己持有租约的组织工作区上派一个带该 `ticket_id` 的云端任务，回答时带上 `cloud_task_id`；bothost 核对任务属于该成员、工作区一致、Ticket 一致且没被别的本机任务占用。此后云端任务替代本机 worker：编排器事件按 `<任务>:<seq>` 映射成 `task.update` 写进 `bot_local_task_updates`（progress 原样、暂停与等待为 waiting、审批和提问为 blocked 并在 question 里指向客户端的任务卡片、结束为 final 报告），照常回放给引擎，引擎再经主 Session 告诉人。回答时补发链接前的事件，推送器（push.ts）在同一事务里转发其后的事件；两边都持有 `task_event_push` 行锁，事件不会落在两者之间。设备不能再为它上报 updates（403），`op: input` 不投递（审批与提问在任务卡片上），引擎的 `op: stop` 改为取消云端任务。

实现说明（总 bot）：总 bot 在每用户的表里占一个伪用户 `org:bot`（冒号保证不会和企微 userid 撞），只有云端实例。企微群消息经准入（发送者须是已加入的成员；单个群每分钟超过 `WECOM_GROUP_PER_MIN` 条的丢弃）后成为它的 `wecom-group` Trigger，没有回复通道。它的引擎握手得到 `acceptMode: observe`、空的 `trustedSources`、`observedSources: ["org"]`、能力只有 `decisions`；引擎用 `decision.recorded` 上报每条 Decision，存 `org_bot_decisions`，其中"would accept"的另记审计，控制台用 `GET /v1/admin/org-bot/decisions` 查看。宿主不让它做任何事：`channel.send` 一律丢弃，日程与本机任务不支持，用它的 business token 派云端任务或投递给成员都是 403。握手里的 `acceptMode`、`observedSources` 与 `decisions` 能力、`decision.recorded` 方法是对 daily-tools 宿主接口 v1 的增补，Dovetail 的引擎都已实现。`observedSources` 是后补的：群里的人不在引擎的任何名单上，只给空的 `trustedSources` 时，引擎不问模型就把每条消息按 `not_a_member` 忽略，总 bot 什么都不评估；点名为被观察的 Source 之后，任何人的消息都只作为推断出来的候选去评估，不当显式请求。C6 有两个脚本：`e2e/c6.ts` 用引擎替身验 bot 宿主这一侧的全部行为（含刷屏上限、非成员、成员 bot 不上报）；`e2e/c6-engine.ts` 换成真实的引擎（precinct-dovetail 的 `@precinct/daily` 跑在 dsh 里，假模型），验两边真的对得上——上面这个缺口就是它第一次跑时发现的。

总 bot 扩权（ADR 0008，设计，未实现）：总 bot 是三层里的第 1 层。在上面的 observe 之外，bothost 握手按能力再授予三项，作用只到提议、整理和提醒：`project.read`、`knowledge.write`、`notify`。握手仍给 `acceptMode: observe`、空的 `trustedSources`、`observedSources: ["org"]`；`capabilities` 在 `decisions` 之外加这三项。引擎经 daily-tools 宿主接口里对应的新方法使用它们（方法名实现期定），宿主只放行握手给出的能力。能力和方法是对宿主接口 v1 的增补，按次版本号发；成员的引擎握手里没有这三项，总 bot 也不复用成员引擎的 `org-tools`。

驱动总 bot 的 Source 在 `wecom-group` 之外加两个（名字实现期定）：项目变更，即 `services/project` 的事件（Issue 状态转换、交付单、评审、CI、watchdog 信号），由 `services/project` 以服务令牌调 bothost 的内部端点送入；定时巡检，即 bothost 的 schedule 到点给总 bot 一条 Trigger。过去总 bot 不支持日程，这是新开的一种；巡检的周期和配置方式实现期定，引擎能不能自己建日程，ADR 0008 没写，仍按不支持。

- `project.read`：只读组织内全部项目的 Issue、交付单、评审、CI 结果和 watchdog 信号，项目不能退出（用户 2026-12-02 决定）。宿主用 `org:bot` 的 business token 调 `services/project` 的只读接口，令牌只带读范围；项目没有「退出总 bot 可读范围」的开关。
- `knowledge.write`：写组织知识，放在伪用户 `org:knowledge` 的命名空间里（同项目工作区 `project:<id>` 的做法）。所有写入一律提交为待定 revision，机制同 3.7 文件类：`revisions.state = proposed`，`parent` 是提交时的最新版本；提交时带总 bot 给的理由（字段名实现期定）。由有知识评审权限的成员在连廊看板的「知识」页签里批准后生效，批准时 parent 不是最新就返回冲突；驳回的不生效。没有免审，首期也不分级、不分类。知识评审权限由管理员在目录里授予（数据结构和控制台入口实现期定）。`org:bot` 的令牌在 sync 里只能提交 `proposed`，不能批准、驳回，也不能直接写最新版本。评审在看板「知识」页签里做（3.7）。
- `notify`：经 Outbox 通知相关的人。消息在宿主里进收件人的 Outbox，与入队同一事务，补发、按 id 幂等和企微熔断都沿用上面。收件人只能是与事项相关的组织成员，例如 Issue 的创建人与负责人、项目负责人、有知识评审权限的成员；不发企微群（群里主动行为仍在首期外）。消息带「总 bot」来源标记，不冒充成员。停滞提醒的做法是：定时巡检或项目变更的 Trigger 到来后，总 bot 用 `project.read` 找出停滞的 Issue，再经 `notify` 发给相关的人。条数上限与同一事项去重沿用企微通道的循环保护，具体值实现期定。

仍然拒绝：派单、执行、改 Issue 状态、批准交付，不因握手里多了三项能力而放宽，一律 403 并记审计。具体是：建、改、分派 Issue，改 `parent`、`blocked_by`，用它的 business token 派云端任务（`POST /v1/tasks`）或投递给成员；`task.launch` 和本机任务（上面已经不支持）；Issue 状态转换、改派；交付单的评审、批准、合并，以及待定知识 revision 的批准和驳回，包括它自己提交的。写 Issue 评论也拒绝：评论经 Subscription 直接到 Worker（F13），等于绕过派单。拦截放在两层：宿主对引擎的调用不在授权列表里就丢弃；服务端按令牌里的 `org:bot` 身份拒绝，所以引擎绕过宿主也写不进去。`channel.send` 仍一律丢弃，总 bot 发通知只走 `notify`。

「形成提议」不新增写入能力，仍走 3.7 的路径：Decision 里 would accept 的在看板上成提议，人确认后才成为 Issue、才能派出。ADR 0008 的三项能力里没有建「提议」状态 Issue 这一项，所以总 bot 自己不建单。验收见 PRD C11。

实现说明（退出组织，PRD F7）：access 在一个事务里把成员标为已退出、撤销其全部设备并各发 `wipe`、停用工作区密钥、删 gateway_token，并按当时的策略 `memory.on_leave` 留下一条 `leave_jobs`。bothost 的 leave worker 执行：停掉该成员的引擎连接、daily 回合进程和未结束的云端任务；策略为 `export_then_destroy` 时先把 bot 记录（Trigger、Outbox、落账、日程、本机任务、bot 工作区变更流）和编排器上的 bot 工作区打包存进 `leave_exports`；然后删除 bothost 里该成员的全部 bot 记录、设备事件日志里发给他各设备的消息与回合副本（只留撤销与 `wipe`）、sync 里的 bot 工作区变更流与租约、编排器上的 bot 工作区目录。组织工作区留在云端（归组织）。管理员移除成员走同一条路。退出后重新加入从零开始，工作区密钥用新版本；加入与退出用成员行锁串行，上一次的清理没做完时加入返回 409。

导出是成员自己的记忆：随这次退出被撤销的设备用它最后一个 refresh_token 取回（`POST /v1/access/export`）；更早单独被撤销的设备（丢失、被盗）取不到。管理员能看到导出存在与大小、能删除，但只有策略 `memory.admin_access` 为 `read` 时才能读内容，被拒的读取也记审计。导出目前没有自动过期，要管理员删除。

### 3.4 云沙盒编排（Go）

- 接口：`Executor.Create(spec) → id`、`Start`、`Pause → snapshot_id`、`Resume(snapshot_id)`、`Stop`、`Events(id) → stream`。
- containerd 实现：每任务一个容器；镜像 = Node + dsh（版本锁）+ 同版本 bundle；卷：工作区副本（从 sync 拉取）、dsh home；网络命名空间只放通 Gatehouse 与 Cloister API；资源档位 cgroup；暂停 = 停进程 + 卷快照回写 sync + 释放容器；恢复 = 新容器 + 拉快照 + 同 session_id。
- daily 档位：最小规格，cwd 为 bot 工作区副本，空闲由 bothost 通知退出。
- 事件：dsh JSON-RPC 事件聚合为 Event（契约），发到 bothost 的 task-events Source；审批/提问类事件先到该用户 Router。
- 凭据：容器 env 白名单；包装器 `gh`/`lark-cli`/`cloister-cli` 从 tmpfs 读 business_token；镜像构建期扫描无密钥。

实现说明（PR 4，`services/orchestrator`）：

- 沙盒根文件系统用目录（`SANDBOX_ROOTFS`，只读挂载）而不是镜像拉取，镜像构建留到发布流水线；e2e 用宿主的 node 现场拼一个最小 rootfs。
- 网络：容器只有自己的 loopback，不放通任何地址；出口是每个任务一个 unix socket 反向代理（只转发 `/gatehouse/` 与 `/cloister/` 前缀，加 `X-Cloister-Task`，其余 403），socket 目录只读挂进沙盒。这样"只放通 Gatehouse 与 Cloister API"不依赖 iptables。
- 凭据：business_token 是编排器用 Ed25519 签的短期 JWT（最长 1 小时），写在宿主 tmpfs（`/dev/shm/cloister/<task>`）上，只读挂到 `/run/cloister/secrets`，TTL 过 80% 时轮换；沙盒停止时先删凭据再拆容器。env 整体替换为白名单。
- 工作区：启动时从 sync 拉指定 revision（或快照）物化到任务目录；暂停/结束时提交新 revision（author kind `task`），dsh session 文件追加到 `sessions/<file>` 流，然后把租约交回 `return_to` 设备。取消不回写。
- daily 档位（PR 7）：`/internal/v1/daily/{user}`（POST 起、GET 查、DELETE 停）。沙盒 cwd 为 `CLOISTER_BOT_DIR/<user>/workspace`，dsh home 为同目录下 `home`，都跨次保留；凭据只有网关令牌和 `task.launch` business_token；`DAILY_TOOLS_HOST` 指向沙盒里的 `daily.sock`，每条连接转发到 `BOTHOST_DAILY_ADDR`。引擎退出（bothost 发 `engine.idle` 后）即删沙盒；租约令牌给了就按期续约。
- 未做：工作区静态加密密钥、gVisor/Kata 运行时。

### 3.5 watchdog

- 规则：Ticket 超过 N 分钟无 report；同一工具调用参数连续重复 ≥ 5 次；回合数超阈值无进展；沙盒 CPU 长期打满无事件；bothost/gatehouse 健康探测失败。
- 动作：`orchestrator.Pause`，写 Trigger 到该用户 Source `watchdog`，审计记录。只读 SQLite 副本来自 sync 的最新变更流重放，不进引擎进程。

实现说明（`services/watchdog`）：独立进程，只读 orchestrator 的 `tasks` / `task_events` 和 sync 的 bot 变更流（`bot_changes`），不读引擎的 SQLite。"只读副本"做成看门狗自己表里的投影（`watchdog_bot_tickets`），不是每个成员一份 SQLite：两条 Ticket 规则只用得到 `ticket` 表，而看门狗和变更流本来在同一个 Postgres 里。

- 已做的规则：打转（当前这次运行里最近 `WATCHDOG_REPEAT_N` 条事件都是同一个工具调用的 progress，即 `tool.name` 与 `tool.args_hash` 都相同；runner 没报 `tool` 或没给 `args_hash` 时比较 `summary`）；停滞（`WATCHDOG_STALL_S` 内没有任何事件，且不是在等人：最后一条不是 waiting / approval_request / question / blocked）。
- 动作：每个任务的每次运行只处理一次（`watchdog_actions` 先占位，多副本和后续轮询都看得到）。暂停任务（快照、租约还给设备）→ 写审计 `watchdog.pause` → 调 bothost 的内部端点，bothost 给该成员的 Router 路由一条 `watchdog` Trigger，并直接给本人发一条带任务链接的通知（客户端和企微），不依赖模型回合。暂停请求带 `expected_run`，编排器在同一把任务锁里核对，所以针对上一次运行的结论不会停掉恢复后的新一次运行。某一步失败就从做到的那一步接着做（审计记录的 id 按任务和运行固定，重复写只有一条）；暂停已经生效但应答丢了时，重试会看到任务在同一次运行里已暂停，照常记审计并通知。
- 健康：按 `WATCHDOG_HEALTH_MS` 探测 bothost、orchestrator，以及配置了地址的 access、sync、Gatehouse；连续 `WATCHDOG_HEALTH_FAILS` 次失败记为 down。结果存 `watchdog_health`，控制台用 `GET /v1/admin/health` 读；状态变化写审计 `watchdog.health_down` / `watchdog.health_up`。
- 成员 bot 的 Ticket：按游标增量读各成员的 bot 变更流，只投影还开着、最新 Assignment 在跑、又不是在等人（有待回答的问题、投递失败，或最近的 report 是 waiting / ready / blocked / failed / dropped）的 Ticket。没有 report（`silent`）：在跑的 Assignment `WATCHDOG_TICKET_SILENT_S`（默认 1800）秒没有新 report，按看门狗自己的时钟算，主力设备事件流断着（bot 不在可达的地方）时不计时；回合数（`turns`）：worker 连续 `WATCHDOG_TICKET_TURNS_N`（默认 8）个回合结束（`idleAt` 前进）都没有新 report。每段安静期（同一个 Assignment、同一条最近 report）只处理一次（`watchdog_ticket_actions`）：调 bothost 的内部端点（带 `ticket_id` 和 `spell`，不带 `task_id`），给 Router 一条 `watchdog` Trigger、给本人发通知（客户端和企微），写审计 `watchdog.ticket`。只提醒，不停工作：引擎没有暂停单个 Ticket 的方法，Ticket 对应的云端任务已经由上面两条任务规则看着。
- 待确认停留过久（ADR 0008，设计，未实现）：Issue 进入待确认后，超过 `WATCHDOG_CONFIRM_S`（名字和默认值实现期定）还没点「开工」或退回，就在看板上标出，并给负责人本人发提醒（客户端与企微），写审计。按进入待确认的时间（`issue_events`）算，每次停留只处理一次（`watchdog_actions` 占位，同上）；不自动开工，也不自动退回。上面两条 Ticket 规则只投影有在跑 Assignment 的 Ticket，待确认的不在其中，所以单列这一条。
- 没做："沙盒 CPU 长期打满无事件"需要编排器报 cgroup 用量，目前用"长时间没有事件"代替。

### 3.6 策略

- 三级：edition → department → user；合并规则"下级只能收紧"由 `services/org` 的合并函数实现，输出带版本号的策略快照；结构见架构文档 6.4。
- 下发：Alcove `cloister` 插件轮询 + 长连接推送；Gatehouse 经 Resolve 拿到当前版本。
- 组织任务不设执行者白名单（ADR 0008，设计，未实现）：组织任务（工作区归 `cloister` 插件的任务）可以用任何已登记的执行者，包括本机模式，策略里没有执行者白名单这一项。`executors.local.enabled` 仍是总开关，关掉后本机不能执行任何任务（`gateway-token`、`bot-gateway-token` 照现状返回 403）。宿主仍尽量约束：内置运行时和托管模式的执行者由 `cloister` 插件的拉起钩子给组织网关路由，模型流量经过 Gatehouse；工作区只读期间以只读方式拉起，`PRECINCT_ORG_BLOCKED` 时拒绝启动，不碰个人凭据；做不到只读的执行者，在只读期间不在组织工作区里拉起。这些由 Alcove 宿主执行：`task.launch` 带 `executor` 时，宿主只核对执行者是否已登记、能否满足只读要求，做不到就回 `accepted: false` 并带原因，Router 换一个或请人决定。本机模式用用户自己的订阅，模型流量不经 Gatehouse、不做脱敏、不进组织审计，Cloister 看不到也核验不了，这是已知取舍（第 6 节）；组织要管住只能关 `executors.local.enabled`，或者以后再加白名单。「组织工作区固定用 dsh」改为「可以用任何执行者」。
- `daily_bot.default_primary`（ADR 0008，设计，未实现）：默认值从 `cloud` 改为 `device`：成员有一台已批准的设备时，首次就把它注册成主力。只影响没有显式设置这一项的组织和新加入的成员；已经显式写了 `cloud` 的组织、已经在云端激活的成员不自动迁移。`daily_bot.allow_local_primary` 仍有效，禁止后 Index 只在云端；设备离线时沿用架构文档 4.6 的排队与一键切回；云端的 Index 派本机执行者只能沿用 `local_task` 确认卡（3.7）。

### 3.7 项目与任务流转

PRD 第 3 节第 11 项、F9–F13。状态机与 Gitea 流转见 [task-flow.html](task-flow.html)，服务入口、成员权限和运行配置见 [services/project](../services/project/README.md)。ADR 0008 在本节的增补（PRD 第 12 项、F14–F20）逐处标出，都是设计，没有实现；没标的是现状。

**三层里的位置（ADR 0008，设计，未实现）。** Issue 只派给人：负责人是成员，Cloister 不指定、不登记、也不需要知道执行者。负责人的 bot 就是成员的 bot（Router，ADR 0008 称 Index），默认在这位成员本机的 Alcove（`daily_bot.default_primary` 默认 `device`，见 3.6）；设备离线时沿用架构文档 4.6 的排队和一键切回云端。云端的 Index 可以派云沙盒，派本机执行者只能沿用 `local_task` 确认卡，要有设备在线、有人接下。执行规划归负责人的 Index，不归 Cloister：交给哪个执行者、拆成几步、还是请本人动手，都由它决定。本机的 dsh、Index 运行时、Pi、Codex、Claude Code 是第 3 层的执行者，不直连 Cloister：Worker 只经 `orchestrator_report` 向 Router 报告，交付由 Router 和宿主提交，时间线的触发者仍是成员。Router 是否接受仍照下文；接受并做完计划后，Issue 停在「待确认」，不派任何 Worker，本人看过计划、点「开工」才执行，这一关对每个项目 Issue 都有，不能关掉（见下文状态机）。下文的「负责人的 bot」指这个 Index；「Worker」在云端是沙盒里的 Worker，在设备上是 Index 选的执行者。

**服务与数据。** 新服务 `services/project`（TS），表放在同一个 Postgres：`projects`（名称、负责人、项目工作区、策略开关）、`project_members`（成员与角色 owner / member）、`project_repos`（绑定的 Gitea 仓库）、`issues`（标题、正文、创建人、负责人、交付物类型 `file | code | answer`、是否要评审、状态、当前 `ticket_id`）、`issue_events`（时间线，只追加：状态转换、评论、交付、评审，各带触发者和时间）、`deliveries`（交付单：Issue、轮次、类型、引用——文件类是待写回的 revision，代码类是仓库和 PR 编号，答复类是正文；状态 open / changes_requested / approved / merged / closed；CI 结果）。Issue 在 Cloister 里，不放 Gitea：项目里的任务不全是代码。ADR 0008 再加（设计）：`issues.parent`（可空）；`issue_blockers`（下游 Issue、上游 Issue，对外字段叫 `blocked_by`）；`issues.blocked_reason`（`dependency` 或 `worker`，空表示没受阻）；`issue_events` 的回报事件带可选的 `executors`。

**状态机。** 状态只由下表的事件推动，`services/project` 在一个事务里改 `issues.state` 并写 `issue_events`；同一事件重复到达按事件 id 幂等。

| 转换 | 触发 | 来源 |
|---|---|---|
| 提议 → 待分派 | 人确认 | 总 bot 的 Decision（`org_bot_decisions`）里 would accept 的，可以在看板上转成提议；Index 提交的子 Issue 直接落在提议，由成员本人确认，创建人记为确认的人（ADR 0008） |
| 待分派 → 已分派 | 负责人 bot 的 Router 接受 | bot 变更流里 `issue:<id>` 的 `thread` 行订阅了一个 Ticket |
| 已分派 → 待确认（ADR 0008） | Router 做完计划，Ticket 停在待确认，没有在跑的 Assignment；原「已分派 → 进行中」由这一行和下一行取代，项目 Issue 都要经过待确认 | bot 变更流里 `ticket` 行的状态（字段由 Dovetail SPEC 定） |
| 待确认 → 进行中（ADR 0008） | 本人点「开工」，Assignment running | 本人在面板或确认卡上操作，引擎采纳后写 `ticket` 行，经 bot 变更流 |
| 待确认 → 待分派（ADR 0008） | 本人退回 | 同上；随后 `thread.stop` |
| 进行中 ⇄ 等人 / 受阻 | Worker 报 `waiting` / `blocked`；人回复 | bot 变更流；watchdog 判停滞的同样进这一列并标记 |
| 进行中 → 评审中 | Worker 报 `ready` 并带交付物 | bot 变更流 |
| 进行中 → 已完成 | 答复类免评审，`ready` 即采纳 | bot 变更流 |
| 评审中 → 进行中 | 要求修改；CI 失败 | 看板上的评审；Gitea webhook |
| 评审中 → 已完成 | 人批准后写回 / 合并 / 采纳成功；免评审的文件类收到交付即自动批准，写回成功才算 | 看板；Gitea webhook；`services/project` 自己 |
| → 待分派 | bot 不接；Worker 报 `failed` / `dropped`；负责人改派；本人在待确认里退回（ADR 0008） | bot 变更流（不接看 `decision` 行，见下）；看板 |
| → 已关闭 | 拒绝交付；不做了 | 看板；Gitea PR 未合并就关闭 |
| → 受阻（依赖）（ADR 0008） | 新建、人确认提议、退回、改派，本来要转入待分派，但 `blocked_by` 里还有未完成的上游 | `services/project` 自己 |
| 受阻（依赖）→ 待分派（ADR 0008） | 最后一个未完成的上游变为已完成（自动，触发者 `project`）；或人把最后一个未完成的上游从 `blocked_by` 里删掉（触发者是这个人） | `services/project` 自己；看板 |

改派、退回待分派或主动撤回时，bothost 发送 `thread.stop` 停止原代的执行。重新派单创建新 Ticket。要求修改和 CI 失败时保留原 Ticket。批准并写回、合并或采纳成功时发送 `thread.closed merged`。拒绝交付或 PR 未合并即关闭时发送 `thread.closed closed`。

**待确认：开工须本人确认（ADR 0008，已实现）。** Router 接受并做完计划后，Ticket 停在待确认，引擎不派任何 Worker（这是引擎一侧的约束，Dovetail SPEC 定）。本人看过计划、点「开工」才执行，也可以先改计划再开工，或者退回。这一关对每个项目 Issue 都有，没有策略开关，不能关掉。确认的地方：主力在本机时是 Alcove 面板，经 `daily` 插件转给引擎（`plan.update`，Dovetail SPEC 9.2）；主力在云端时发一张确认卡到客户端或企微，点击由 bothost 落账并经 `action.settled` 告诉引擎，做法同 3.3「改设置要人确认」，点击只能由负责人本人发出，卡片的补发和企微熔断走既有规则。点「开工」后引擎写 `ticket` 行，`services/project` 从变更流读到 Assignment running 才把 Issue 推到进行中；退回走「→ 待分派」，同样发 `thread.stop`。负责人不在时任务会停着，watchdog 标出停留过久的（3.5），不自动开工也不自动退回。服务端也把一道关：Issue 不在进行中时，`services/project` 拒绝为它换 git 令牌，带这个 `issue_id` 的 `POST /v1/tasks` 也拒绝（409），引擎一侧出错时不会越过本人确认。看板有「待确认」一列。

**依赖与自动解除阻塞（ADR 0008，设计，未实现）。** `blocked_by` 是同一项目内的上游 Issue 列表，写入时检查，不许成环。只有「已完成」算上游完成，「已关闭」不算。

- 转入：Issue 要转入待分派时（新建、人确认提议、退回、改派），只要有未完成的上游，就改为转入受阻，`blocked_reason = dependency`，不向负责人派单：没有 `issue.assigned` Trigger，也没有派单邀请。Worker 报的 `blocked` 记 `blocked_reason = worker`，和依赖受阻同在看板的「等人 / 受阻」列，靠原因区分；只有 `dependency` 的受阻会被自动解除，`worker` 的仍由人回复解除。
- 解除：上游转已完成的同一个事务里（同一事件 id 重复到达幂等），`services/project` 查所有 `blocked_by` 含它的下游；下游处于 `dependency` 受阻、其余上游也都已完成的，转待分派，写 `issue_events`（触发者 `project`，带上游 Issue id），并像普通的待分派一样落一条派单命令，服务重启后从未发出的命令继续。人在看板上删掉依赖时走同一个转换，触发者是这个人。
- 上游被关闭：不解除。下游停在受阻，看板标出「上游已关闭」，由人删依赖或关掉下游。
- 已分派及之后：再加未完成的上游，只记录并在看板上标出，不改状态，也不停手上的活。
- `parent`：首期只表示归属，看板按它归拢子 Issue；父子之间不联动状态（ADR 0008 没有规定父子联动）。Index 把子任务升级成子 Issue 时用它，见下「设备上的收件与回报」。

**和引擎怎么连。** bothost 加一个 Source `project`，只收 `services/project` 的内部调用（服务令牌），和 client、delivery 一样以 `org` 送进引擎、原 Source 记在 `meta.cloisterSource`。与 delivery 不同：Issue 是人开的，Trigger 带 `human: true` 和创建人为 actor，所以是 explicit 请求；总 bot 的提议要人点确认后才以确认人为 actor 发出。每个 Issue 一个 Thread `issue:<id>`，Trigger 种类：`issue.assigned`（标题、正文、项目工作区或仓库；另带 Trigger 字段 `deliverable`，文件、代码类和要评审的答复类再带 `review: true`：文件、代码类即使免评审也带，交付要写回或合并之后才算完）、`issue.comment`、`issue.review`（要求修改的意见、CI 失败摘要）。Router 接受后建的 Ticket 订阅这个 Thread；带 `review` 的还以 own 方式跟随它，`ready` 不结束 Ticket，等上面的 `thread.closed`。之后的评论和评审意见经 Subscription 直接到 Worker，不再经 Eval。`services/project` 和 watchdog 一样按游标读 sync 的 bot 变更流：`issue:*` 的 `thread` 行的 `subscriptions` 给出 Ticket，`ticket` 行给出最近一次报告和交付物。Router 不接时不会有 Ticket，所以另读 `decision` 表：它按 Thread 存，`thread = issue:<id>` 的行里结论为 `ignore` 或 `unavailable` 的就是不接，`value` 里的理由写进时间线，Issue 回到待分派；结论为 `accept` 而 10 分钟内仍没有订阅的 Ticket，标异常。

Dovetail 侧的改动见 Dovetail SPEC 第 9 节：Trigger 加 `review`、`deliverable` 两个可选字段；`orchestrator_report` 在 `ready` 时带 `deliverable`（`{kind: "file", paths}`、`{kind: "code", repo, branch, pr}`、`{kind: "answer", text, sources}`），随 `ticket` 行进变更流；宿主 → 引擎加 `thread.closed`、`thread.stop` 两个请求。Ticket 与 Issue 的对应不用引擎另报，`thread` 行本来就在变更流里。daily-tools 宿主接口按次版本号增补。

**设备上的收件与回报（ADR 0008，设计，未实现）。** 设备上的 Index 不另开通路，就走上面「和引擎怎么连」的 `issue.assigned` Trigger：主力在本机时，bothost 经 `bot.turn` 把 Trigger 送到设备上的引擎，主力在云端时送云端引擎。评论、评审意见、CI 失败（`issue.comment`、`issue.review`）同样以 Trigger 经 `bot.turn` 送到设备引擎，要求修改仍回到同一个 Ticket。Router 是否接受、建 Ticket、选执行者、派 Worker 都在引擎里，`bot 不接` 时退回待分派，照上文不变。设备离线时 Trigger 排队，一键切回云端后由云端的 Index 接着处理（3.3）。报告、交付物和 `executors` 由引擎写在 `ticket` 行上，经 bot 工作区复制进 sync 的变更流（3.3），`services/project` 照上文按游标读取，不另开回报接口；「已分派 → 待确认 → 进行中」同样由变更流推动：计划做完的 Ticket 停在待确认，本人点「开工」后 Assignment running 才推到进行中。

`orchestrator_report` 增加可选字段 `executors`（用了哪些执行者、各做了什么，格式由 Dovetail 定）。`ticket` 行的报告带它时，`services/project` 把它写进 `issue_events` 的回报事件，显示在时间线上，原样存、原样显示（长度上限实现期定），只是说明文字：不进状态机，不影响交付单、评审、看板列和完成判定，Cloister 不据此做判断。

Index 把子任务升级成子 Issue 派给别人时（`parent` 指向当前 Issue），因为 bot 发不出 explicit 请求（F9），它建的子 Issue 落在提议，由成员本人在面板或看板上点确认后才派出，创建人记为确认的人；确认之前 `issue_events` 里只记这笔是这位成员的 Index 提交的。

**收件端兜底与分流（ADR 0008，设计，未实现）。** 收件端（`services/agent-inbox`、`services/agent-channels`，现状已实现）和 `/v1/project/dispatch/*` 的邀请、确认、领取、回报，只供没装 Alcove 的成员，行为同现状；两条硬规则不变：确认开始只能在已登录的看板网页上完成，确认之前标题和正文不进本地、不进模型。装了 Alcove 的成员不再收到收件邀请。判定放在 `services/project` 生成本代派单的时候（新建、重新指派、依赖解除后转入待分派）：负责人至少有一台已批准、未撤销的设备，且这台设备注册过 `device:<device_id>` 的 BotInstance（装了 Alcove 并启用 `daily` 插件），就算装了 Alcove，只发 `issue.assigned` Trigger，不创建收件邀请；否则创建收件邀请。判定不看设备是否在线，离线时 Trigger 排队，不回头补发邀请。已经发出的邀请不收回，仍可确认；之后的新一代派单再按当时的状态判定。

**文件类：写回前停一下。** 现在云端任务结束就提交新 revision、把租约交回设备（3.4）。Issue 的任务改成：结束时把产出提交成**待定 revision**（`revisions.state = proposed`，`parent` 是任务开始时的 base_revision），不动工作区的最新版本；交付单显示它和 parent 的文件差异，文本逐行，Word / Excel 首期并排给两版的预览。批准时 sync 把它提升为正式 revision：parent 仍是最新版本就直接提升；不是就返回冲突，Issue 回到进行中，Trigger 里写明基线已变，Worker 在新基线上重做。被拒绝的待定 revision 保留到 Issue 关闭后再清理。免评审的文件类不跳过这一步：`services/project` 收到 `ready` 就自动批准，走同一个提升，成功才进已完成并发 `thread.closed merged`，冲突同样回到进行中。项目工作区放在伪用户 `project:<id>` 的命名空间里（同 `org:bot` 的做法），成员设备可以只读拉取；成员自己在本机改要走同样的待定 revision 和评审：现状只做云端任务这一条，本机这一条按 ADR 0008 提前为设计，见下面「桌面执行交付」。

文件交付的版本由宿主确定。编排器在公布文件 `ready` 事件前固化当次文件清单。Project 读取 `Assignment.report.sourceEventId`，核对云任务、事件序号、派单代次、Ticket、Assignment 和 run，再把这份清单绑定到交付轮次。Worker 随后修改工作区时，已交付的内容仍可复现。文件与代码验收见 [C9](../e2e/c9.ts) 和 [C10](../e2e/c10/run.sh)。

**代码类：Gitea。**

- 凭据：组织在 Gitea 里建一个 bot 账号，登记一个 OAuth2 应用，管理员在控制台授权一次。刷新令牌加密存在 `services/project`，访问令牌一小时过期（Gitea 默认 `ACCESS_TOKEN_EXPIRATION_TIME`），用时现换。Gitea 的令牌不进沙盒，也不下发到设备。
- 推送：沙盒只放通 Gatehouse 和 Cloister API（3.4），所以 Worker 的 git remote 指向 Cloister 的 git 代理 `/cloister/git/<project>/<repo>.git`；代理用 business_token 鉴权，范围 `repo.push:<project>/<repo>`，只允许推 `cloister-cli branch` 返回的本代分支，由代理用 bot 账号的访问令牌转发给 Gitea。首代使用 `issue-<id>`，重新分派时为新代分配独立分支。已登记的 PR 沿用其分支。首期代码类 Issue 只派云端执行；设备上的执行按 ADR 0008 提前为设计，走同一个代理，由 `cloister` 插件用 org_token 换短期令牌，不进执行者的环境，见下面「桌面执行交付」。
- 开 PR：Worker 用包装器 `cloister-cli pr open`（范围 `repo.pr:<project>/<repo>`），由 `services/project` 调 Gitea 的建 PR 接口，同时带上评审人（默认 Issue 创建人，项目可配固定评审人），正文写 Issue 链接。
- 保护：`main` 设为保护分支，要求 PR 和至少一个批准，并开启必需的状态检查、配上 CI 的检查名（Gitea 里要单独开，只要求批准不会挡住 CI 未过或还在跑的合并）；bot 账号不在直推名单里。所以代码类不能免评审，开 Issue 时这一项固定为要评审；自动合并也就只会在 CI 通过后发生。项目绑定仓库时 `services/project` 检查这几项，包括状态检查至少配了一个检查名，不满足就拒绝绑定并说明缺哪项。
- webhook：`POST /v1/project/gitea/webhook`，用 Gitea 的签名头校验；按 `X-Gitea-Event-Type` 分发，按项目仓库、派单代次及已登记的分支和 PR 关联 Issue：

| 事件 | 动作 |
|---|---|
| `pull_request` opened | 交付单挂上 PR，Issue → 评审中 |
| `status`、`workflow_run` completed | 失败时发 `issue.review`，Issue 回到进行中。同一提交重跑通过且没有待处理的人工修改意见时，原交付单回到评审中，保留有效批准。 |
| `pull_request_sync` | Worker 推了新提交，Issue → 评审中 |
| `pull_request_review_rejected` | 意见作为 `issue.review` 发给 Ticket，Issue → 进行中 |
| `pull_request_review_comment`、`issue_comment`（`is_pull`） | 作为 `issue.comment`，不改状态 |
| `pull_request_review_approved` | 交付单标已批准；项目开了自动合并就调合并接口并带 `merge_when_checks_succeed` |
| `pull_request` closed | 已合并：Issue → 已完成，结束 Ticket，删分支；未合并：Issue → 已关闭 |

webhook 会丢：每 5 分钟按开着的交付单向 Gitea 对一次 PR 状态，补上漏掉的事件。

**桌面执行交付（ADR 0008，已实现；代码类改为成员自己推送）。** 主力在本机时，负责人的 Index 在设备上驱动本机执行者。执行者不直连 Cloister，也拿不到组织令牌：Worker 只经 `orchestrator_report` 向 Router 报告，交付由 Router 和宿主提交。

- 代码类（用户决定：成员自己推送，与 #36 把 Gitea 写操作改为人工一致，连廊不持 Gitea 写凭据，git 代理不放行推送）：成员在 Alcove 连廊设置的「组织工作区」里把项目仓库的一份 clone 设为该仓库的代码工作区（核对 remote，挂到 `cloister` 插件、走成员 bot 的网关授权，不同步，退出组织时随组织数据删除）。设备上的引擎为 Ticket 选了本机执行者时，`task.launch` 带 `project`，`cloister` 插件接住，以所有者身份在该工作区里 `task.start`（固定工作区、分支、执行者），本地分支 `alcove/issue-<id>`。每轮结束先提交 worktree，再用 `GET /v1/projects/{p}/issues/{id}/branch`（只给负责人，Issue 须已开工）给的代际分支名与 clone 地址，以成员本机的 git 凭据推送；推送失败在面板上给「重试推送」，成功后给「开 PR」打开 compare 页面，报告带 `{kind: "code", repo, branch, url}` 交给引擎。成员开的 PR 由 Gitea webhook 按分支名 `issue-<id>[-gN]` 认领（核对 Issue、仓库、代次与默认分支，每次同步复查目标分支）并建交付单；之后的 CI、评审、合并与云端相同。文件类 Issue 暂不支持本机执行者，launch 明确拒绝，由 Router 改派云沙盒。
- 文件类（接口已实现：`POST /v1/projects/{p}/issues/{id}/file-delivery`，设备侧在 Alcove 的流程未接，见上一条）：项目工作区只读拉到本机（上文已允许），Worker 改的是一份副本。交付时宿主用 org_token 向 sync 提交待定 revision（`revisions.state = proposed`），`parent` 是任务开始时拉取的 base_revision；设备不能直接写最新版本。提交带 Issue id 和派工代次。引擎的 `ticket` 行报 `ready` 并带 `{kind: "file", paths}`，经变更流到 `services/project`（照上文读取），`services/project` 按 Issue id、派工代次和 Ticket 找到这份待定 revision，建交付单，Issue 转评审中；revision 编号是否写进 `deliverable`、对不上时怎么办，实现期定。待定 revision 一经提交不可变，所以不用像云端那样另外固化文件清单。其余同上文文件类：交付单显示与 parent 的差异，批准时 parent 仍是最新版本才提升，否则返回冲突，Issue 回到进行中，Trigger 里写明基线已变，由 Index 在新基线上重做。免评审的文件类同样走这一步。
- 云沙盒：设备上的 Index 可以为 Issue 派云沙盒。`POST /v1/tasks` 加可选的 `issue_id`；带了就核对调用者是该 Issue 当前代的受理人，任务的事件和交付进该 Issue 的时间线与交付单，规则同云端执行；这样派出的是项目任务：跑在项目工作区（`workspace_id` 填项目 id），从项目当前头开始，不转移设备的工作区租约，也不带 `lease_token`；代码类 Issue 的沙盒和云端执行一样，拿到只限这个 Issue 绑定仓库的推送和开 PR 凭据（orchestrator 按项目任务的绑定发放；有意如此，与云端执行一致），不带设备换来的 Gitea 令牌，也不接受业务令牌里的 repo 范围。任务的 `assignment_id` 是该 Issue 派工所建 Ticket 的当前 assignment（仓库权限和文件交付都按它对），并记入这次派工：Issue 撤回、改派、了结或受托人离开项目时，和云端执行的任务一样被取消。云端的 Index 可以派云沙盒，派本机执行者只能沿用 `local_task` 确认卡。

ADR 0008 已没有待定项。知识分级与按分类免审列为以后再定：首期所有知识写入都要人审，量大到审不过来时再加。

**看板与通知。** `GET /v1/projects/{id}/board` 返回各列的 Issue 和按负责人汇总的负载（已分派 + 进行中的数量算忙），看板页轮询或订阅客户端长连接上的 `project.changed`。看板首期做在 Alcove 里（Dovetail `cloister` 插件的页面），控制台只给管理员一个跨项目的只读总览。浏览器里另有同样功能的网页看板（project 服务的 `/board`）：成员用企微登录，只有已加入且有已获批设备的成员拿得到会话，会话与设备的 org_token 走同一套项目权限，见 `services/project/README.md`。「请评审」「被退回」「已完成」经 bothost 的 Outbox 推给相关的人，走现有的客户端与企微通道。ADR 0008（设计）：看板接口另返回每个 Issue 的 `parent`、`blocked_by` 和受阻原因，按 `parent` 归拢子 Issue；总 bot 的 `project.read` 读的就是这些只读接口（3.3）。待确认是看板的一列。看板另有「知识」页签（ADR 0008，设计）：读 sync 里 `org:knowledge` 的待定知识变更，列出待评审的变更（与上一版的差异、总 bot 给的理由），可以批准或驳回。批准、驳回经 `services/project` 调 sync，只有目录里授予了知识评审权限的成员能做，`org:bot` 不能。Alcove 里的看板页（`cloister` 插件）和网页看板（`/board`）都有这个页签。

**权限与策略。** 项目负责人管成员和仓库；项目成员能开 Issue、能派给项目里任何成员（由这位成员的 Index 规划怎么做，ADR 0008）、能评审。策略加 `projects.enabled`（默认开）和 `projects.code.auto_merge`（默认关）。所有转换、评审、写回、合并写审计，`actor` 是人或 `project`，`on_behalf_of` 是 Issue 创建人。

**首期外。** 对外动作类交付单（批准后才执行的发通知、在业务系统里提交）；Gitea 以外的代码平台（迁移前还在用 Gogs 的，代码类按文件类处理，评审在看板上）；Issue 里程碑；Cloister 指定或登记某台设备上的某个执行者（ADR 0008 不采纳）。Issue 依赖和成员本机改项目工作区走评审，原先列在这里，已按 ADR 0008 提前为设计（见上文）。

## 4. 里程碑

- M1 基础（2 周）：compose 骨架、Postgres/MinIO/Redis、contracts v1、access（企微登录、加入、设备、org_token、策略下发静态）、控制台登录。验收 C1。
- M2 同步与租约（2 周）：sync 服务、变更流、租约。配合 Dovetail `cloister` 插件联调。
- M3 编排（3 周）：Go orchestrator、containerd、镜像、生命周期、事件、凭据隔离。验收 C3、C5。
- M4 bot 宿主与企微（3 周）：Sources、过滤、实例与切换、唤醒、Outbox、企微单聊与推送、总 bot observe。验收 C4、C6。
- M5 组织层与审计（2 周）：目录同步、策略三级、投递、组织知识最小实现、审计查询、gateway-policy。验收 C2、C8。
- M6 watchdog 与控制台补齐（1.5 周）。验收 C7。
- M7 项目与任务流转（3.5 周）：`services/project` 与状态机、bothost 的 `project` Source、sync 待定 revision（1.5 周）；git 代理、Gitea 适配与 webhook（1 周）；看板接口与通知（0.5 周）；e2e（0.5 周）。验收 C9、C10。Dovetail 侧的 `deliverable` 与 Alcove 看板页另算。
- M8 三层协作（ADR 0008，7 周；已实现，验收 C11、C12 通过，C9/C10 的开工确认步骤与设备侧文件类交付未做，见 3.7）：总 bot 扩权与知识（2 周）：握手按能力授权与三个宿主方法、项目变更与定时巡检两个 Source、`org:bot` 令牌在 `services/project` 与 sync 的限制及 403 审计、`notify` 入 Outbox、`org:knowledge` 命名空间与目录里的知识评审权限、知识待定 revision 的批准与驳回、看板「知识」页签；Issue 依赖、待确认与回报（1.5 周）：`parent`、`blocked_by` 与受阻原因、转入与自动解除、Index 提交的子 Issue 落在提议、「待确认」状态与看板列、云端的确认卡、watchdog 的待确认规则、`ticket` 行报告里 `executors` 进时间线；桌面执行交付与收件分流（2 周）：org_token 换短期 git 令牌与 git 代理的放行与拒绝、设备提交待定 revision 并与 `ticket` 行的 `ready` 对上、`POST /v1/tasks` 的 `issue_id`、按「有已批准设备且注册过设备 BotInstance」分流并不再给装了 Alcove 的成员发收件邀请；策略（0.5 周）：`default_primary` 默认值与首次注册设备为主力、contracts 与 policy schema 变更；e2e（1 周）：C11、C12，以及 C9、C10 的确认步骤。验收 C11、C12。Alcove 的 `task_source` 与任务面板、Index 的子 Ticket、执行者选择与待确认、`cloister` 插件的令牌换取与拉起钩子、Dovetail 宿主接口与 `orchestrator_report.executors` 的增补另算。
- 合计约 24 周；TS 与 Go 两人并行，M1–M7 的 17 周可压到 12 周，M8 几乎都在 TS 侧，不跟着压，合计约 19 周。

## 5. 测试策略

端到端为唯一机制：`e2e/` 用 compose 起全套 + 假企微适配器 + 假模型服务 + Alcove 测试构建（或其 e2e 驱动），跑 C1–C8，产出事件序列、快照清单、审计导出、容器内 env dump 等工件到 `e2e/report/`。不写单元测试。

## 6. 风险

- SQLite 变更流的实现复杂度：若 session extension 不可用，退化为"整库快照 + 不可变表并集"，冲突策略不变。
- containerd 直连的运维门槛：compose 内置 containerd 节点；K8s 客户走二期执行器。
- 企微回调的签名与加解密细节、群消息权限范围：验证周第 7 项先走通。
- bothost 与 Dovetail `cloister` 插件、`daily-tools` 引擎三方联调是首期最大的集成风险：先用 contracts 与假端点各自推进，M4 集中联调。
- 项目状态靠 bot 变更流推断：引擎写变更流晚了或 Ticket 的 Thread 没写进去，看板就停在旧状态。对策：C9 断言每一步 10 秒内到看板；变更流里找不到对应 Ticket 的已分派 Issue 超过 10 分钟标异常。
- 代码类依赖组织先从 Gogs 迁到 Gitea；迁移前代码类只能按文件类做。
- 组织任务不设执行者白名单（ADR 0008）：选本机模式执行者的组织任务，模型流量不经 Gatehouse、不做脱敏、不进组织审计，Cloister 也看不到。对策只有关 `executors.local.enabled`，或者以后再加白名单。
- 开工必须本人确认（ADR 0008）：负责人不在时任务会停在待确认。对策：watchdog 标出停留过久的并提醒负责人，不自动开工、不自动退回。
