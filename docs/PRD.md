# Cloister 首期 PRD

版本 0.2 · 对应架构文档 v0.18 · 范围：首期（MVP）

0.2 变更（2026-11-30）：新增项目与任务流转（第 3 节第 11 项、F9–F13、C9–C10）：按 issue / PR 的方式给成员的 bot 派活、评审交付、看板看进度；代码平台按 Gitea 设计。

## 1. 目标

客户自部署的组织云平台：让组织成员的 Alcove（装 `cloister` 插件后）获得企微身份、组织工作区同步、云沙盒执行、全天在线的日常 bot 宿主与企微通道，并让组织获得目录、策略、审计与总 bot。厂商不运营任何业务服务端，一切在客户环境内。

## 2. 用户与场景

- 组织成员：企微扫码加入组织；在 Alcove 里创建组织工作区、本地或云端执行任务；日常 bot 默认云端激活，企微单聊可直接对话。
- 组织管理员：控制台管理目录同步、策略（三级：edition → 部门 → 用户，下级只能收紧）、插件白名单、审计查询、设备审批。
- 组织运维：一套 compose 或 Helm 起全部服务；可整体镜像发布渠道到内网。
- 总 bot：组织级 Sources（首期只有企微群，observe 模式）的 Router 实例。
- 项目成员：在项目里开 Issue、派给某个成员的 bot；评审 bot 交出的东西；在看板上看谁手上有什么、做到哪一步。项目负责人另管成员和绑定的代码仓库。

## 3. 范围

首期内：

1. 接入层：企微网页授权 + 外部扫码登录；加入组织；设备注册与可选审批；org_token 签发/刷新/撤销；工作区密钥（组织密钥）下发与轮换；策略下发与快照版本。
2. 同步存储：每用户命名空间；内容寻址对象（文件）、追加流（会话 JSONL）、快照元数据、bot 工作区 SQLite 记录级变更流；单写者租约（工作区与 bot 工作区同机制，TTL，强制回收）。
3. bot 宿主（TS，不含模型调用、不含引擎）：Sources（客户端长连接、企微回调、成员间投递、任务事件、日程到点、企微群）；程序化过滤；BotInstance 注册与激活切换；唤醒与交付（云端 daily 回合进程 / 转发本机 Alcove）；每用户串行；Outbox 补发；总 bot 实例。
4. 云沙盒编排（Go）：执行器接口；第一实现 containerd；两档任务规格 + `daily` 档位；生命周期创建/运行/暂停成快照/恢复/结束；租约；离散事件；Worker 环境剥离凭据，业务 CLI 经包装器取 business_token；网络白名单（网关与 Cloister API）。
5. 组织层：企微通讯录同步为目录；策略管理；bot 间投递；组织知识（首期只做"文档库挂载 + 权限随来源"的最小实现）；审计（网关调用经 `gatehouse-cloister` 上报、沙盒操作、同步、投递、策略变更、工作区迁移、记忆访问）。
6. 企微通道：单聊与日常 bot 完整对话；推送；确认/拒绝/稍后落账；深链；群聊只作总 bot 的 Source（observe）；循环保护与熔断。
7. watchdog：独立进程；Ticket 停滞、沙盒打转、宿主与网关健康；可暂停 Ticket 并以 Trigger 告知 Router。
8. 控制台（最小）：目录、策略、设备审批、插件白名单、审计查询、健康面板、记忆访问（按策略默认不可读）。
9. 对 Gatehouse：策略端点与审计接收端点（供 `gatehouse-cloister` 插件调用）；Gatehouse 本身作为依赖部署，Cloister 不内嵌网关。
10. 契约：TaskSpec、Event、Snapshot、Policy、BotInstance、Lease、同步对象等以 JSON Schema 在 `contracts/` 发布并版本化。
11. 项目与任务流转：项目（成员、负责人、绑定的代码仓库、项目工作区）；Issue（人新建，或总 bot 提议、人确认）以创建人的名义（explicit 请求）送到负责人的 bot，由它的 Router 接受后照常建 Ticket 执行；Worker 交付时开交付单，按交付物分文件、代码、答复三种，默认要人评审，可选免评审；评审要求修改回到同一个 Ticket；看板按列显示 Issue 状态，并按负责人汇总每个 bot 手上的活；代码平台对接 Gitea（分支、PR、CI 状态、评审、合并）。

首期外：会议 bot；飞书/钉钉/QQ；多档位配额与计费；Kubernetes Job 执行器（第二实现，接口预留）；非企微 SSO；多组织；企微群主动行为；对外动作类交付单（发通知、在业务系统里提交，要逐个接业务系统）；Gitea 以外的代码平台（Gogs 没有 PR 的 API，迁移前代码类交付按文件类处理）；Issue 之间的依赖和里程碑。

## 4. 功能需求

- F1 加入组织全程 ≤ 60 s：扫码 → 回跳 → 设备注册 → 策略快照到达 Alcove。
- F2 组织工作区派云端：本机同步完成 → 租约转移 → 沙盒以同步副本启动 → 事件回到 Router → 企微与客户端都能看到进度 → 暂停成快照释放算力 → 恢复续跑同 session → 结束回写 → 本机拉回。
- F3 bot 主力环境切换（云 ↔ 设备）按架构文档 4.6；本机离线时确定性事项仍由云端宿主完成，需要模型的回合排队并提示一键切回。
- F4 Worker 容器内看不到任何长期凭据；`env` 中无 KEY/SECRET/TOKEN/PASSWORD 命名变量；业务 CLI 经包装器拿到的 business_token ≤ 1 h。
- F5 策略三级合并，下级只能收紧；策略变更产生新版本并下发；Mandate 记录策略版本。
- F6 审计：每条记录含 actor、on_behalf_of、action、resource、workspace_id、data_class、executor_id、task_id、ts、result；网关上报的记录只含脱敏后内容。
- F7 退出组织或被移除：org_token 撤销 → Alcove 的 `cloister` 插件下次联网收到清除指令；云端数据按策略处理（记忆销毁或先导出）。
- F8 企微单聊消息与客户端消息进同一 Thread；企微上的确认按钮直接落账不经模型。
- F9 Issue 状态机：待分派 → 已分派 → 进行中 ⇄ 等人/受阻 → 评审中 → 已完成，另有提议、已关闭；每次转换有触发者和时间，进 Issue 的时间线。负责人的 bot 不接、Worker 报 failed / dropped 时退回待分派并附原因；评审要求修改或 CI 失败回到进行中，仍是同一个 Ticket 和 Worker 会话。总 bot 只能提议，人确认后才投递（bot 发不出 explicit 请求）。
- F10 交付单：文件类显示改了哪些文件和差异，批准后才写回项目工作区，写回前项目工作区已被改过则不硬合并、退回 Worker 在新基线上重做；答复类显示报告正文和来源，批准即采纳；代码类就是 Gitea 上的 PR。免评审只用于文件、答复类：免评审的文件类交付后自动写回，写回成功才算完成，冲突同样退回 Worker；代码类必须有人批准。
- F11 代码类走 Gitea：Worker 在 `issue-<编号>` 分支上提交、推送、开 PR；沙盒和成员设备上都没有 Gitea 凭据，推送和开 PR 经 Cloister 转发；CI 结果、评审结果、合并经 webhook 回到看板；`main` 是保护分支，bot 账号推不上去，没有人批准、CI 没通过都合不进去。
- F12 看板：项目成员按项目看各列 Issue、每张交付单的状态，以及每个成员的 bot 手上有几个已分派、进行中的 Issue；状态变化 10 秒内反映到看板。「请评审」「被退回」「已完成」推到相关的人（客户端与企微）。
- F13 Issue 下的评论经 Subscription 直接给在跑的 Worker 作上下文，不改状态。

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
- C9 文件类 Issue：成员 A 新建 Issue 派给成员 B 的 bot → B 的 bot 接受 → 云端 Worker 改项目工作区里的文件 → ready → 交付单显示差异 → A 要求修改 → 同一 Ticket 继续 → A 批准 → 写回新 revision → Issue 已完成；另跑 bot 不接、总 bot 提议待确认、写回时基线已变三条岔路。导出 Issue 时间线、看板快照和 revision 清单。
- C10 代码类 Issue：compose 里起 Gitea 和一个 runner → 项目绑定仓库 → Worker 经 Cloister 推分支、开 PR（沙盒内 dump 不到 Gitea 凭据）→ CI 失败 → Worker 修复 → 评审要求修改 → 修改 → 批准 → 合并 → Issue 已完成；断言 bot 账号直推 `main` 被拒。导出 webhook 序列与 Issue 时间线。
