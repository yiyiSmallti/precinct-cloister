# Cloister 首期 PRD

版本 0.3 · 对应架构文档 v0.18，另按 ADR 0008（架构文档 v0.22）增补 · 范围：首期（MVP）

0.3 变更（2026-12-02）：按 [ADR 0008](https://github.com/yiyiSmallti/precinct-charter/blob/main/docs/adr/0008-three-tiers-and-alcove-as-ade.md) 的三层协作更新总 bot、项目与任务流转：总 bot 扩权到读组织内全部项目、组织知识写入一律待定 revision、经 Outbox 通知，加项目变更与定时巡检两个 Source，看板加「知识」页签；Issue 只派给人，执行规划归负责人的 Index，开工须本人确认（状态机加「待确认」）；Issue 增加 `parent`、`blocked_by`；`orchestrator_report` 可带 `executors` 进时间线；桌面执行交付提前；装了 Alcove 的成员走 `issue.assigned` Trigger，收件端只留给没装的成员；组织任务不设执行者白名单；日常 bot 默认主力环境改为设备（第 3 节第 12 项、F14–F20、C11–C12，C9、C10 加了确认步骤）。**标 ADR 0008 的内容都是设计，没有实现**；没标的按 0.2 的现状。

0.2 变更（2026-11-30）：新增项目与任务流转（第 3 节第 11 项、F9–F13、C9–C10）：按 issue / PR 的方式给成员的 bot 派活、评审交付、看板看进度；代码平台按 Gitea 设计。

## 1. 目标

客户自部署的组织云平台：让组织成员的 Alcove（装 `cloister` 插件后）获得企微身份、组织工作区同步、云沙盒执行、全天在线的日常 bot 宿主与企微通道，并让组织获得目录、策略、审计与总 bot。厂商不运营任何业务服务端，一切在客户环境内。

## 2. 用户与场景

- 组织成员：企微扫码加入组织；在 Alcove 里创建组织工作区、本地或云端执行任务；日常 bot（Index）现状默认云端激活，企微单聊可直接对话。ADR 0008 把默认改为本机 Alcove 激活，设备离线时可切到云端实例（设计）。
- 组织管理员：控制台管理目录同步、策略（三级：edition → 部门 → 用户，下级只能收紧）、插件白名单、审计查询、设备审批。
- 组织运维：一套 compose 或 Helm 起全部服务；可整体镜像发布渠道到内网。
- 总 bot：组织级 Sources（首期只有企微群，observe 模式）的 Router 实例。ADR 0008 扩权（设计）：读组织内全部项目（项目不能退出）、组织知识写入一律走待定 revision、经 Outbox 通知相关的人，Source 加项目变更与定时巡检；仍不派单、不执行、不改 Issue 状态、不批准交付。
- 项目成员：在项目里开 Issue、派给某个成员，由这位成员的 Index 规划怎么做；评审 bot 交出的东西；在看板上看谁手上有什么、做到哪一步。项目负责人另管成员和绑定的代码仓库。

## 3. 范围

首期内：

1. 接入层：企微网页授权 + 外部扫码登录；加入组织；设备注册与可选审批；org_token 签发/刷新/撤销；工作区密钥（组织密钥）下发与轮换；策略下发与快照版本。
2. 同步存储：每用户命名空间；内容寻址对象（文件）、追加流（会话 JSONL）、快照元数据、bot 工作区 SQLite 记录级变更流；单写者租约（工作区与 bot 工作区同机制，TTL，强制回收）。
3. bot 宿主（TS，不含模型调用、不含引擎）：Sources（客户端长连接、企微回调、成员间投递、任务事件、日程到点、企微群）；程序化过滤；BotInstance 注册与激活切换；唤醒与交付（云端 daily 回合进程 / 转发本机 Alcove）；每用户串行；Outbox 补发；总 bot 实例（扩权见第 12 项）。
4. 云沙盒编排（Go）：执行器接口；第一实现 containerd；两档任务规格 + `daily` 档位；生命周期创建/运行/暂停成快照/恢复/结束；租约；离散事件；Worker 环境剥离凭据，业务 CLI 经包装器取 business_token；网络白名单（网关与 Cloister API）。
5. 组织层：企微通讯录同步为目录；策略管理；bot 间投递；组织知识（首期只做"文档库挂载 + 权限随来源"的最小实现；总 bot 写入组织知识一律走待定 revision，见第 12 项）；审计（网关调用经 `gatehouse-cloister` 上报、沙盒操作、同步、投递、策略变更、工作区迁移、记忆访问）。
6. 企微通道：单聊与日常 bot 完整对话；推送；确认/拒绝/稍后落账；深链；群聊只作总 bot 的 Source（observe）；循环保护与熔断。
7. watchdog：独立进程；Ticket 停滞、沙盒打转、宿主与网关健康；可暂停 Ticket 并以 Trigger 告知 Router。
8. 控制台（最小）：目录、策略、设备审批、插件白名单、审计查询、健康面板、记忆访问（按策略默认不可读）。
9. 对 Gatehouse：策略端点与审计接收端点（供 `gatehouse-cloister` 插件调用）；Gatehouse 本身作为依赖部署，Cloister 不内嵌网关。
10. 契约：TaskSpec、Event、Snapshot、Policy、BotInstance、Lease、同步对象等以 JSON Schema 在 `contracts/` 发布并版本化。
11. 项目与任务流转：项目（成员、负责人、绑定的代码仓库、项目工作区）；Issue（人新建，或总 bot 提议、人确认）以创建人的名义（explicit 请求）送到负责人的 bot，由它的 Router 接受后照常建 Ticket 执行；Worker 交付时开交付单，按交付物分文件、代码、答复三种，默认要人评审，可选免评审；评审要求修改回到同一个 Ticket；看板按列显示 Issue 状态，并按负责人汇总每个 bot 手上的活；代码平台对接 Gitea（分支、PR、CI 状态、评审、合并）。Issue 只派给人：执行规划归负责人的 Index，Cloister 不指定、不登记执行者（ADR 0008，见第 12 项）。
12. 三层协作增量（ADR 0008，设计，未实现，对应 SPEC M8）：
    - 总 bot 扩权：能力 `project.read`、`knowledge.write`、`notify`。`project.read` 读组织内全部项目，项目不能退出。`knowledge.write` 写伪用户 `org:knowledge` 的命名空间：一律提交待定 revision，经有知识评审权限的成员批准后生效，驳回的不生效，权限由管理员在目录里授予，没有免审。连廊看板加「知识」页签，列出待评审的变更（与上一版的差异、总 bot 给的理由），可批准或驳回。`notify` 经 Outbox 通知相关的人。Source 在企微群之外加项目变更与定时巡检。派单、执行、改 Issue 状态、批准交付仍一律拒绝（403）。
    - Issue 增加 `parent` 和 `blocked_by`；上游 Issue 完成后，下游自动解除阻塞。Index 提交的子 Issue 落在提议，由成员本人确认后派出。
    - 开工须本人确认：状态机在已分派和进行中之间加「待确认」，Router 接受并做完计划后进入，本人点「开工」才执行，不能关掉；看板加「待确认」列，watchdog 标出停留过久的。
    - `orchestrator_report` 增加可选字段 `executors`（用了哪些执行者、各做了什么），随 `ticket` 行进变更流，写进 Issue 时间线，只作说明，Cloister 不据此做判断。设备上的报告、交付物经 bot 工作区复制进变更流，`services/project` 照 3.7 读取，不另开回报接口。
    - 桌面执行交付：代码类由 `cloister` 插件用 org_token 换短期 git 令牌，经 git 代理只推 `issue-<id>` 分支并开 PR；文件类在本机提交为待定 revision。云沙盒任务可由设备上的 Index 发起，带 Issue id。
    - 策略：`daily_bot.default_primary` 默认值从 `cloud` 改为 `device`，只影响没有显式设置的组织和新成员；组织任务不设执行者白名单，`executors.local.enabled` 仍是总开关。
    - 收件分流：装了 Alcove 的成员（有已批准的设备，且注册过设备 BotInstance）按 `issue.assigned` Trigger 收件，经 `bot.turn` 到设备上的引擎，不再给他发收件邀请；成员收件端（`services/agent-inbox`、`services/agent-channels`）和 `/v1/project/dispatch/*` 只供没装 Alcove 的成员，是兜底。

首期外：会议 bot；飞书/钉钉/QQ；多档位配额与计费；Kubernetes Job 执行器（第二实现，接口预留）；非企微 SSO；多组织；企微群主动行为；对外动作类交付单（发通知、在业务系统里提交，要逐个接业务系统）；Gitea 以外的代码平台（Gogs 没有 PR 的 API，迁移前代码类交付按文件类处理）；Issue 里程碑（Issue 依赖已按 ADR 0008 移入第 12 项）；知识分级与按分类免审（ADR 0008 列为以后再定，首期所有知识写入都要人审）；Cloister 指定或登记某台设备上的某个执行者（ADR 0008 不采纳）。

## 4. 功能需求

- F1 加入组织全程 ≤ 60 s：扫码 → 回跳 → 设备注册 → 策略快照到达 Alcove。
- F2 组织工作区派云端：本机同步完成 → 租约转移 → 沙盒以同步副本启动 → 事件回到 Router → 企微与客户端都能看到进度 → 暂停成快照释放算力 → 恢复续跑同 session → 结束回写 → 本机拉回。
- F3 bot 主力环境切换（云 ↔ 设备）按架构文档 4.6；本机离线时确定性事项仍由云端宿主完成，需要模型的回合排队并提示一键切回。ADR 0008 把 `daily_bot.default_primary` 的默认值改为 `device`（见 F18）。
- F4 Worker 容器内看不到任何长期凭据；`env` 中无 KEY/SECRET/TOKEN/PASSWORD 命名变量；业务 CLI 经包装器拿到的 business_token ≤ 1 h。
- F5 策略三级合并，下级只能收紧；策略变更产生新版本并下发；Mandate 记录策略版本。
- F6 审计：每条记录含 actor、on_behalf_of、action、resource、workspace_id、data_class、executor_id、task_id、ts、result；网关上报的记录只含脱敏后内容。
- F7 退出组织或被移除：org_token 撤销 → Alcove 的 `cloister` 插件下次联网收到清除指令；云端数据按策略处理（记忆销毁或先导出）。
- F8 企微单聊消息与客户端消息进同一 Thread；企微上的确认按钮直接落账不经模型。
- F9 Issue 状态机：待分派 → 已分派 → 待确认（ADR 0008，见 F20）→ 进行中 ⇄ 等人/受阻 → 评审中 → 已完成，另有提议、已关闭；每次转换有触发者和时间，进 Issue 的时间线。负责人的 bot 不接、Worker 报 failed / dropped 时退回待分派并附原因；评审要求修改或 CI 失败回到进行中，仍是同一个 Ticket 和 Worker 会话。总 bot 只能提议，人确认后才投递（bot 发不出 explicit 请求）；ADR 0008 扩权后仍如此（F14）。Issue 加 `blocked_by` 后的受阻与解除见 F15。
- F10 交付单：文件类显示改了哪些文件和差异，批准后才写回项目工作区，写回前项目工作区已被改过则不硬合并、退回 Worker 在新基线上重做；答复类显示报告正文和来源，批准即采纳；代码类就是 Gitea 上的 PR。免评审只用于文件、答复类：免评审的文件类交付后自动写回，写回成功才算完成，冲突同样退回 Worker；代码类必须有人批准。
- F11 代码类走 Gitea：Worker 在本次派单分配的 Issue 分支上提交、推送、开 PR；沙盒和成员设备上都没有 Gitea 凭据，推送和开 PR 经 Cloister 转发；CI 结果、评审结果、合并经 webhook 回到看板；`main` 是保护分支，bot 账号推不上去，没有人批准、CI 没通过都合不进去。
- F12 看板：项目成员按项目看各列 Issue（ADR 0008 起有「待确认」列，另有「知识」页签，见 F14）、每张交付单的状态，以及每个成员的 bot 手上有几个已分派、进行中的 Issue；状态变化 10 秒内反映到看板。「请评审」「被退回」「已完成」推到相关的人（客户端与企微）。
- F13 Issue 下的评论经 Subscription 直接给在跑的 Worker 作上下文，不改状态。

以下 F14–F19 是 ADR 0008 的设计，没有实现：

- F14 总 bot 扩权：bot 宿主握手按能力授权，在 `decisions` 之外加 `project.read`（读组织内全部项目，项目不能退出）、`knowledge.write`、`notify` 三项，Source 在企微群之外加项目变更与定时巡检。知识写入一律是待定 revision（`org:knowledge` 命名空间），没有免审；有知识评审权限的成员在连廊看板的「知识」页签里批准后才生效，驳回的不生效，权限由管理员在目录里授予。页签列出待评审的变更，显示与上一版的差异和总 bot 给的理由。通知经 Outbox，收件人只限与事项相关的成员。派单、执行、改 Issue 状态、批准交付（包括评论、改派、批准或驳回知识 revision）一律 403 并记审计；服务端按令牌里的 `org:bot` 身份拦，不只靠宿主。知识分级与按分类免审列为以后再定。
- F15 Issue 层级与依赖：Issue 可带 `parent` 和 `blocked_by`（同一项目内，不许成环）。上游没完成时，下游停在受阻、不向负责人派单；最后一个上游已完成的同一事务里，下游自动回到待分派并派单，时间线记触发者 `project` 和上游 Issue。上游被关闭不会自动解除。`parent` 首期只表示归属，不联动状态。Index 把子任务升级成子 Issue 时，bot 发不出 explicit 请求（F9），所以子 Issue 落在提议，由成员本人确认后派出，创建人记为确认的人。
- F16 派单只派给人：Issue 的负责人是成员，Cloister 不指定也不登记执行者，执行规划归负责人的 Index。`orchestrator_report` 可带 `executors`（用了哪些执行者、各做了什么），随 `ticket` 行进变更流，写进 Issue 时间线，只作说明，不影响状态、评审或看板列。设备上的报告、交付物、`executors` 经 bot 工作区复制进变更流，`services/project` 照 3.7 读取，不另开回报接口；评论、评审意见、CI 失败以 Trigger 经 `bot.turn` 送到设备上的引擎。时间线的触发者仍是成员。
- F17 桌面执行交付：代码类，`cloister` 插件（Alcove 宿主一侧）用 org_token 换短期 git 令牌，经 git 代理只推本 Issue 本代的 `issue-<id>` 分支并开 PR；令牌只换给插件，不进执行者的环境，也不是 Gitea 凭据。文件类在本机提交待定 revision，评审、写回、基线已变的处理同 F10。设备上的 Index 可以为 Issue 派云沙盒，带 Issue id，交付同 F10、F11。
- F18 第 2 层默认位置与执行者：组织任务不设执行者白名单，可以用任何已登记的执行者，包括本机模式；`executors.local.enabled` 仍是总开关，关掉后本机不能执行任何任务。本机模式用用户自己的订阅，模型流量不经 Gatehouse、不做脱敏、不进组织审计，这是已知取舍；组织要管住这一点，只能关总开关，或者以后再加白名单。`daily_bot.default_primary` 默认 `device`，成员有一台已批准的设备时首次就把它注册成主力；只影响没有显式设置的组织和新加入的成员，已显式写了 `cloud` 的组织和已在云端激活的成员不自动迁移。`daily_bot.allow_local_primary` 仍有效，禁止后 Index 只在云端。
- F19 收件分流：装了 Alcove 的成员（至少一台已批准、未撤销的设备，且这台设备注册过设备 BotInstance）收 Issue 走 `issue.assigned` Trigger，主力在本机时经 `bot.turn` 到设备上的引擎，不再给他发收件邀请；其余成员仍走收件端和 `/v1/project/dispatch/*`，是兜底，两条硬规则（确认只在已登录的看板网页上做；确认前标题和正文不进本地、不进模型）不变。判定在生成本代派单时做，不看设备是否在线；已发出的邀请不收回。
- F20 开工须本人确认：项目 Issue 的 Router 接受并做完计划后进入「待确认」，不派任何 Worker；本人看过计划、点「开工」后进入进行中，也可以先改计划再开工，或者退回，退回则回到待分派。这一关对每个项目 Issue 都有，不能在设置里关掉。主力在本机时在 Alcove 面板上确认，主力在云端时确认卡发到客户端或企微。watchdog 标出在「待确认」停留过久的 Issue 并提醒负责人；看板有「待确认」一列。

## 5. 非功能需求

- 部署：单机 compose（Postgres、S3 兼容对象存储、Cloister 各服务、Gatehouse、containerd 节点）可跑完 e2e；多节点由 Helm 承载（二期完善）。
- 容量：按活跃并发而非注册人数；云端 daily 回合进程容量模型以验证周第 4 项数字为准。
- 可用性：bot 宿主与 watchdog 可多副本；每用户串行由分布式锁保证。
- 安全：全部内网 TLS；对外只有企微回调入口；明文记忆只在服务端数据库，管理员访问按策略默认不可读并审计。
- 无遥测：不向厂商发送任何数据；健康面板与日志供客户运维。

## 6. 依赖与接口

- Gatehouse（独立部署）+ `gatehouse-cloister` 插件（Dovetail）。
- Dovetail 的 `cloister` 插件与 `platform-core`/`org-tools`/`daily-tools` bundle；云沙盒镜像内置同版本 bundle。
- 企业微信自建应用；containerd；Postgres；S3 兼容对象存储。
- Gitea（OAuth2 应用、webhook、保护分支、Actions 或其它会写提交状态的 CI；自动合并用合并接口的 `merge_when_checks_succeed`），版本在验收时锁定。
- Alcove 的 `task_source`、任务面板与 Index 规划（子 Ticket、逐个选执行者、做完计划后停在待确认），`cloister` 插件的令牌换取与拉起钩子；Dovetail 的 `orchestrator_report.executors`、`task.launch` 的 `executor`、`worktree`，以及宿主接口增补（ADR 0008，设计；Alcove SPEC 3.1、3.2，Dovetail SPEC 5、9）：M8 的设备侧与引擎侧，不在 Cloister 仓库内。
- Dovetail 的 Worker 工具与 `daily-tools` 引擎：`ready` 报告带交付物，Issue 的 Thread 与 Ticket 的对应（SPEC 3.7）。

## 7. 验收标准（端到端）

单机 compose 环境 + 假企微适配器（可切真企微）+ 一台 Alcove 测试构建：

- C1 加入组织 → 设备审批 → 策略快照到达 → 审计可查。
- C2 组织工作区本地执行经 Gatehouse → 脱敏审计记录出现在控制台。
- C3 派云端任务全链路（F2），含暂停/恢复与本机拉回，产出事件序列与快照清单。
- C4 日常 bot：企微单聊设提醒 → 云端 daily 回合进程拉起 → 到点提醒同时到客户端与企微 → 主力环境切到设备 → 对话连续 → 设备离线 → 企微仍收到提醒并提示切回 → 强制回收 → 设备回线后冲突 Ticket 呈现给用户。
- C5 Worker 凭据隔离：在沙盒内 dump env 与文件系统，断言无长期凭据；business_token 过期后调用失败。
- C6 总 bot：企微群消息 → 总 bot 实例 Eval → 只记 "would accept" 不行动 → 控制台可见。
- C7 watchdog：人为让一个任务打转 → 被暂停 → Router 收到 Trigger → 用户收到通知。
- C8 退出组织：F7 全链路。
- C9 文件类 Issue：成员 A 新建 Issue 派给成员 B 的 bot → B 的 bot 接受并做完计划 → Issue 停在待确认，B 点「开工」前没有任何 Worker 被拉起（ADR 0008，确认卡发到 B 的客户端或企微）→ B 点「开工」→ 云端 Worker 改项目工作区里的文件 → ready → 交付单显示差异 → A 要求修改 → 同一 Ticket 继续 → A 批准 → 写回新 revision → Issue 已完成；另跑 bot 不接、总 bot 提议待人确认、写回时基线已变、B 在待确认里退回四条岔路。导出 Issue 时间线、看板快照和 revision 清单。
- C10 代码类 Issue：compose 里起 Gitea 和一个 runner → 项目绑定仓库 → Issue 停在待确认，负责人点「开工」后 Worker 才拉起（ADR 0008）→ Worker 经 Cloister 推分支、开 PR（沙盒内 dump 不到 Gitea 凭据）→ CI 失败 → Worker 修复 → 评审要求修改 → 修改 → 批准 → 合并 → Issue 已完成；断言 bot 账号直推 `main` 被拒。导出 webhook 序列与 Issue 时间线。

以下 C11、C12 是 ADR 0008 的验收，对应 ADR 验收第 5、第 2 条的 Cloister 侧，C12 里也含第 4 条的 Cloister 侧；设计，未实现；报告写到 `e2e/report/`：

- C11 总 bot（扩权后）：企微群消息被识别为需求 → 总 bot 记 "would accept"，看板上出现对应提议 → 人确认后成为 Issue、派给成员；某个 Issue 停滞 → 定时巡检触发总 bot，它用 `project.read` 读组织内全部项目、找到这个 Issue，经 Outbox 提醒相关的人，客户端与企微都收到；定时巡检把已完成的 Issue 整理成知识：一律提交待定 revision（`org:knowledge`），在看板「知识」页签里显示与上一版的差异和总 bot 给的理由，有知识评审权限的成员批准后生效，驳回的不生效，基线已变的返回冲突，没有评审权限的成员批准或驳回被拒。另跑拒绝岔路：总 bot 的令牌派单、改 Issue 状态、批准交付、写评论、批准或驳回知识 revision 各返回 403，审计里各有一条。导出提议与 Issue 时间线、revision 清单、403 与审计记录。
- C12 项目 Issue 在本机执行：成员 A 新建代码类 Issue 派给成员 B；B 的主力在本机（有已批准的设备，且注册过设备 BotInstance）→ B 没有收到收件邀请，`issue.assigned` Trigger 经 `bot.turn` 到设备上的引擎 → B 的 Index 接受并做完计划，选托管模式的 Codex，Issue 停在待确认 → B 在面板上点「开工」，Codex 在 `issue-<id>` worktree 里实现 → `cloister` 插件用 org_token 换短期 git 令牌，经 git 代理推送并开 PR → CI、评审；A 要求修改后同一个 Ticket 继续 → 批准、合并 → Issue 已完成；时间线里有 `executors`。断言 B 不点「开工」时没有任何 Worker 被拉起，执行者进程的环境、文件和网络抓包里没有 org_token 与 git 令牌，令牌推 `main` 或别的分支被代理拒绝，令牌换取只对该 Issue 当前代的受理人成功，托管 Codex 的模型流量经 Gatehouse 且控制台审计里有记录。另跑几条岔路：B 在待确认里退回，Issue 回到待分派；文件类，本机提交待定 revision，交付单显示差异，批准后提升，基线已变返回冲突；设备上的 Index 派云沙盒，带 Issue id，交付进同一个 Issue；设备离线时 Trigger 排队，一键切回云端后由云端的 Index 接着处理，计划做完后确认卡发到 B 的客户端或企微；`executors.local.enabled=false` 时 `gateway-token` 与 `bot-gateway-token` 返回 403；没装 Alcove 的成员 C 仍收到收件邀请，确认前响应里没有标题和正文；依赖：Issue Y 的 `blocked_by` 是 X，X 完成前 Y 停在受阻，没有 Trigger 也没有邀请，X 已完成的同一事务里 Y 回到待分派并派单，X 被关闭时 Y 不解除；Index 提交的子 Issue 落在提议，B 确认后才派出，创建人记为 B；Issue 在待确认里停过阈值，watchdog 标出并提醒 B。导出 Issue 时间线、git 代理日志、令牌换取与拒绝记录、抓包摘要和 revision 清单。
