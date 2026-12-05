# 属性测试清单（precinct-cloister）

本文件列出 origin/main 上修过的每一个缺陷，以及覆盖它的属性测试，或不写的原因。

## 约定

- 编号 B01–B146 按 origin/main 上的提交时间排序。来源是提交短哈希和 PR 号。
- **不在 main 上的修复：无。** 远端各分支都已 squash 合入 main；对它们改过的文件，分支头与 squash 提交内容一致。
- JS/TS 属性测试用 fast-check（devDependency）+ node:test，文件名 `*.prop.test.*`，放在被测代码旁的 `test/` 目录。
  - 连 Postgres 的属性测试文件名是 `*.pg.prop.test.ts`。
- 每个性质都用固定次数，几秒内跑完；失败时 fast-check 打印种子与收缩后的反例。
- 回退验证（“已回退验证”一列）：把该修复撤回（`git apply -R` 或手工撤回该处），确认属性失败并记下收缩后的反例；再恢复代码，确认属性通过。
  - 撤回只在工作区临时做，没有提交。
  - 并发类性质的收缩反例每次可能不同，表里记的是验证时那一次。
- 发现 3 个新缺陷（在未改动的 main 上失败的属性），见下一节。三个都已修：access 关停挂起、project 重复提交 500、bothost 带 issue_id 派任务 400（按选定的方案改成真正的项目任务）。

## 新发现的缺陷

每条属性都在未改动的 main 上跑过，确认失败。已修的去掉了 skip；还没修的用 `skip` 跳过，跳过原因以 `NEW BUG:` 开头。

- **access 进程收到 SIGTERM 时，正在建立中的设备事件流会让进程永远不退出。**
  - 位置：`services/access/src/events.ts` 的 `attach`（关闭顺序在 `services/access/src/main.ts`）。
  - 现象：SIGTERM 到达时，已经过了路由（正在鉴权或回放）的流请求，会在 `events.stop()` 结束已打开的流之后才 attach。`app.close()` 一直等它，进程不退出。
  - 反例：`[1,1]`：一条流，请求刚发出就发 SIGTERM。
  - 修复：`stop()` 之后再来的流，`attach` 直接回 503（`retry-after: 1`、`connection: close`），客户端换副本重连。必须带 `connection: close`：`app.close()` 只关它开始时空闲的连接，之后才回完的 keep-alive 连接会一直挂着。
  - 测试：`services/access/test/stream.pg.prop.test.ts` :: SIGTERM while a device stream is still connecting ends the process too，已去掉 skip。修复前的 main 上失败（进程超时不退出）；只修 503 不带 `connection: close` 时 2 条以上的流仍会挂住；修好后连跑 5 次都通过。
- **bothost：为已开始的项目 Issue 派云端任务（`POST /v1/tasks` 带 `issue_id`）总是 400。**
  - 位置：`services/bothost/src/app.ts` 的任务派发，以及契约 `task-spec` 的 schema。
  - 现象：Issue 检查通过后，租约先 transfer 给新任务，组装的 spec 带上了转来的 `lease_token`；但 task-spec 规定带 `project` 的任务 `lease_token` 必须是空串（且要求 `ticket_id`）。校验失败，租约被还回设备，请求答 400。
  - 反例：`["running",true]`（本人的、running 状态的 Issue）→ 400 `task-spec: /lease_token must be equal to constant`。
  - 修复（选定方案：改成真正的项目任务，去掉这条路上的租约）：带 `issue_id` 的派发不再碰工作区租约，也不查设备工作区的 revision。任务跑在项目工作区里，从项目当前头开始，和云端执行的项目任务一样：`workspace_id` 和 `workspace_source` 是项目 id（revision 0），`lease_token` 为空，`return_to` 为空。`project.assignment_id` 是该 Issue 派工所建 Ticket 的当前 assignment（取引擎同步上来的 Ticket；Ticket 不是这次派工的、还没同步上来、或派工已终止时 409），因为仓库权限和文件交付都按它核对。任务记入新表 `bot_device_project_tasks`：派工的 `thread.stop`/`thread.closed` 会把它标为取消，取消扫描也会取消 Issue 已换人、换代、了结或受托人已离开项目和组织的任务。请求里的 `workspace_id` 必须是项目 id，不能带 `lease_token`。Issue 的检查不变（本人受理、未了结、已开工，待确认时仍 409），另加两条：受理人得是项目成员（403），Issue 已记下的 Ticket 要和请求的一致（409）。这类任务没有云端派工记录，`/v1/tasks/{id}/resume` 改为核对 Issue 仍是本人的、已开工、还在同一代和同一 Ticket，再走项目的 resume 端点；已标取消的、派工已终止的、或 Ticket 的当前 assignment 已不是它的，也不能恢复。这类任务的事件走本机任务卡片转给引擎时（bot_local_tasks.cloud_task_id 关联），也按项目 worker 的规则转：结构化 `report` 原样带 `deliverable`（只认 Issue 种类的），一轮跑完却没有 ready 报告记为 failed，暂停记为 waiting（`services/bothost/test/cloudtask.prop.test.ts` :: a linked project task relays its structured reports with the deliverable, and a run without a ready report fails；还原成按普通云端任务转时失败）。原来这条路从没成功过（总是 400），没有在用的调用方：Alcove 的 cloister 插件派云端任务时不带 `issue_id`。
  - 测试：`services/bothost/test/app.pg.prop.test.ts` :: a dispatch for a started Issue of the caller launches a project task in the project workspace, and no workspace lease moves，a project task dispatched from the device resumes through the project endpoint while its Issue is still the caller's and started，以及 a task dispatched from the device for an Issue is cancelled when the Issue is stopped, reassigned, withdrawn, settled or loses its member。三条在修复前都失败（第一条另核对 `assignment_id` 是 Ticket 当前的 assignment：用 Ticket id 时失败；第三条去掉取消登记时失败）。B135 被拒情形的性质仍通过。
- **project：同一派工在交付前再次提交设备文件清单，答 500。**
  - 位置：`services/project/src/app.ts` 的 `POST /v1/projects/:project/issues/:id/file-delivery`。
  - 现象：设备提交的 proposal 固定是 `task_id=device:<ticket>`、`assignment_id=<ticket>`、`run=1`、`round=0`。在 ready 报告把第一份变成交付（改到交付轮次）之前再提交一次，撞上表的 UNIQUE(project, workspace, issue, task_id, assignment_id, run, round)，错误 23505 被当成内部错误。设备在应答丢失后重试，会一直得到 500。
  - 反例：`[2]`（同一派工提交两次）→ 第二次 500 `{"error":"internal"}`。
  - 修复：提交前先查这个派工有没有还在等 ready 报告的清单（round 0）。同样的清单（重试）答原来的 revision；不同的清单答 409，等前一份交付后再交。是否应改成“新清单替换旧清单”属于产品决定，这里没做。
  - 测试：`services/project/test/projection.pg.prop.test.ts` :: a device may submit its manifest again before the first one was delivered，已去掉 skip，并加了“重试答同一个 revision、不同清单答 409”的检查。修复前在 main 上失败（第二次 500）。这不是任何已修缺陷的回归，是写 B132 时发现的。

## Postgres 属性测试

`*.pg.prop.test.ts` 直接调用被测服务的真实模块（被测部分不用替身；它调用的其他服务用测试内替身，见下）。每个文件建一个一次性数据库，用各服务自己的迁移（顺序同 e2e：access、sync、orchestrator、bothost、project、watchdog），跑完删掉。
- 帮助函数在 `services/access/test/pg-harness.ts`。
- 驱动方式：
  - access、sync、project、bothost 的 HTTP 接口：用 `buildApp` + `inject`。
  - bothost 的定时任务、离职清理、引擎连接：调用 `DailyHost`、`LeaveWorker` 的真实类。
- 并发与交错：
  - 一部分用 `Promise.all` 制造真实并发（多连接）。
  - 需要确定交错顺序时，在测试里另开一个事务持有服务自己用的锁（advisory 锁或行锁），用 `pg_locks` 等到请求排上队，再放开。B69、B77 是这样做的。
- 故障注入（都从数据库一侧做，不改产品代码）：
  - 让签发失败（B17、B20）：短暂移走 edition 策略层，或给成员放一把解不开的工作区密钥。
  - 事务中途失败（B22、B24）：临时在 `audit` 表上建一个 BEFORE INSERT 触发器，对指定动作 RAISE。
  - 回放读失败（B23）：另开一个带 `statement_timeout` 的连接池，并用另一个连接以 ACCESS EXCLUSIVE 锁住 `device_events`。
  - LISTEN 连接断开（B21）：用 `pg_terminate_backend` 杀掉事件监听的后端连接。
  - 引擎在认领期间挂断（B38）：另一个连接锁住 `bot_daily_runners`，等 hello 排上队后关掉连接再放锁。
- 真实 SSE（B08、B12、B16、B18、B21、B23、B31）：服务自己的 `listen()` 监听临时端口，用 node 的 fetch 读流；B12 启动 `src/main.ts` 子进程并发 SIGTERM。
- 引擎套接字（B35、B37、B38、B41、B45、B53、B76、B80、B82、B87、B96、B139）：两个 `DailyHost` 副本共用一个库；引擎是替身套接字，按 engine-wire 测试用的线格式（每行一条 JSON-RPC）收发。
- 外部服务替身：bothost 测试里，sync 与编排器是测试内的一个 HTTP 服务器（B30、B65、B66），离职导出的编排器接口也是（B60、B89）；看板登录（B117–B119）同时跑 access 与 project 的 `buildApp`，企微是传给 access `buildApp` 的替身（`wecom` 参数）。
  - 宿主向引擎发的请求（replica.apply、action.settled 等）由替身套接字按方法应答；编排器是可替换的函数，B96 用它让取消返回 409、500、502。
- Gitea 替身（B111、B115、B116、B130）：测试内的 HTTP 服务器，持有仓库、PR、评审、提交状态与分支保护；project 的 `buildApp` 上按 main.ts 的方式 `registerGitea`，回调接真实的 `applyGiteaEvent` + `Flow`。webhook 用集成密钥按 Gitea 的方式签名后经 `inject` 投递；定期对账直接调用 `registerGitea` 返回的 `reconcile`。
- watchdog（B57、B58、B67、B92）：直接调用 `Watchdog.tasks()`、`.tickets()`。编排器的暂停与 bot 宿主的 watchdog 接口是同一个测试内 HTTP 替身：暂停按编排器契约处理可选的 `expected_run`（不在该 run 时 409），可以先失败、或暂停成功但丢掉应答；退避时间由测试把 `updated_at` 往前拨，不真等。
- 项目派工端到端（B128、B136）：project 的 `buildApp` + `startJobs`（outbox 循环）把命令经 HTTP 发给真实的 bothost `buildApp`（`listen()` 在临时端口）；两边共用一个库。Issue、改派由 project 的接口创建，成员、设备与设备 bot 实例是种子行。
- project 检查点与投影（B108 jobs 一半、B109、B112、B132）：跑 project 自己的 `startJobs`，或直接调用 jobs 循环执行的 `projectChanges`；bot 变更（ticket、decision 行）按 bothost 副本的写法放进成员的变更流、游标之后。B132 的设备文件清单经真实 file-delivery 端点提交，评审经 reviews 端点。
- 网关 resolve（B145）：access 的 `buildApp` 配上业务公钥，测试按编排器的格式签 runner 的 gateway.token（EdDSA JWT）。
- **没有 `DATABASE_URL` 时这些测试显示为 skipped，不失败。** 没有 Postgres 的 CI 不受影响。
- 运行（需要一个允许 CREATE DATABASE 的用户）：

```sh
DATABASE_URL=postgres://postgres@127.0.0.1:5432/postgres node --test \
  services/access/test/*.pg.prop.test.ts services/sync/test/*.pg.prop.test.ts services/bothost/test/*.pg.prop.test.ts \
  services/project/test/*.pg.prop.test.ts services/watchdog/test/*.pg.prop.test.ts
```

## npm 依赖与测试替身

- 根锁文件里的 `ws`、`@types/ws`，以及 `services/cloister-mcp/npm` 与 `services/cloister-mcp/acceptance` 两个锁文件的全部依赖（含 express 与 `@modelcontextprotocol/sdk`），在用户同意后从 registry.npmjs.org 装在测试机上。
  - 锁文件里的地址是 registry.npmmirror.com，被本环境的出网代理拒绝；改从 npm 官方源取同一路径的包。
  - 每个包下载后先按锁文件的 `integrity`（sha512）核对，一致才解包；不一致的不用。实际全部一致，没有被拒的包。
  - 只解包，不运行任何安装脚本。锁文件与 package.json 都没改，node_modules 不提交。
  - MCP 的包按镜像里的布局解析：`services/cloister-mcp/node_modules` 指向 `npm/node_modules`，`services/gitea-mcp/node_modules` 指向 `../cloister-mcp/npm/node_modules`（两个符号链接都只在本机，已加入 `.git/info/exclude`）。
- 装好之后：
  - `services/bothost/test/ws-fallback.ts`（`ws` 替身）与 `services/gitea-mcp/test/sdk-errors-fallback.mjs`（SDK 错误类替身）不再生效。它们只在依赖缺失时接管模块解析，留着给没装依赖的环境用。
  - redirect-policy 测试（B141、B142）直接导入 auth.mjs 与 SDK 的真实代码，并经 express 上真实的 `installAuth` 走 HTTP 注册。
  - B123 经真实的 `/token` 端点刷新（auth.mjs `installAuth` + SDK 的 token handler + `exchangeRefreshToken` + oauth-store）；看板是测试内 HTTP 替身，每次刷新选择应答成员、503 或 401。
  - 上面的测试都在真实代码上重做了回退验证。
- B102、B103、B140、B143 现在可写，本轮按要求没有写。

## Go 属性测试

- 编排器（B36）用 `pgregory.net/rapid`（已加入 `services/orchestrator/go.mod`，v1.3.0）。
- 运行：`cd services/orchestrator && go test ./internal/daily/ -run Prop`。

## 运行全部属性测试

```sh
DATABASE_URL=postgres://postgres@127.0.0.1:5432/postgres node --test \
  contracts/test/*.prop.test.ts fake/test/*.prop.test.ts services/*/test/*.prop.test.ts services/*/test/*.prop.test.mjs
(cd services/orchestrator && go test ./internal/daily/ -run Prop)
```

不设 `DATABASE_URL` 时，Postgres 那部分跳过。
fast-check 作为 devDependency 加在根和 contracts、fake、bothost、project、watchdog 的 package.json 里；sync、access、cloister-mcp、gitea-mcp 的测试用根上的 fast-check。

## 统计

- main 上的修复：146 条。不在 main 上的：0 条。
- 有属性测试且回退验证过的：104 条。
- 另有 3 个新发现的缺陷，都已修，测试已去掉 skip（见上）。
- 排除（e2e/CI/部署/样式/检查工具）：22 条。
- 不可属性测试（含回退不可区分）：7 条。
- 可在 Postgres 下写但本轮未写：13 条。

## 清单

| 编号 | 来源 | 缺陷 | 属性测试（文件 :: 测试名）或不写的原因 | 已回退验证 |
|---|---|---|---|---|
| B01 | d28d0a6 (#1) | 假端点 bot 变更推送里客户端给的 seq/kind/bot_user_id 盖过了服务端分配的值（fake/server.ts） | `fake/test/fake.prop.test.ts` :: bot changes: the server numbers and attributes every accepted change; non-holders only insert history rows | 是：手工回退（...ch 放到最后）失败：非持有方插入 memory 行带 bot_user_id:"u1"，被客户端值盖过 |
| B02 | d28d0a6 (#1) | 假端点追加会话流时只在读请求体之前查租约，读完请求体后租约可能已换人（fake/server.ts） | `fake/test/fake.prop.test.ts` :: a stream append is checked against the lease as it is once the body has arrived | 是：手工回退（先查租约再读请求体）失败：[true,1]，上传中途租约转走后仍 200 |
| B03 | d28d0a6 (#1) | bot_changes_push 的 insert/update 可以不带 row（contracts/v1 + fake/server.ts） | `contracts/test/schemas.prop.test.ts` :: bot_changes_push: insert and update need their row, delete does not | 是：手工回退（删 if/then）失败：op=insert 无 row 被接受 |
| B04 | d28d0a6 (#1) | 客户端 Trigger、按钮 Trigger、Outbox 的幂等键不分用户，别人的同名键会撞上（fake/server.ts） | `fake/test/fake.prop.test.ts` :: client messages: one Trigger per user and client_msg_id, with a bounded id | 是：手工回退（id 与去重都不含用户）失败：另一用户先发过同一 client_msg_id，本用户的消息被吞 |
| B05 | d28d0a6 (#1) | Trigger id 由客户端输入拼成，长度无界（fake/server.ts） | `fake/test/fake.prop.test.ts` :: client messages: one Trigger per user and client_msg_id, with a bounded id | 是：手工回退（id 直接拼 client_msg_id）失败：128 字符 client_msg_id 生成的 id 超出契约（响应校验 500） |
| B06 | d28d0a6 (#1) | biz:task.launch 的回送设备没有固定为持有租约的设备（fake/server.ts） | `fake/test/fake.prop.test.ts` :: a task launched with a business token gives the lease back to the device that held it | 是：手工回退（device: a.device）失败：["biz","finished"]，租约留在任务上 |
| B07 | d28d0a6 (#1) | 登记 bot 实例不要求调用方自己的已批准设备（fake/server.ts） | `fake/test/fake.prop.test.ts` :: bot instances: only an approved device of the caller can be registered | 是：手工回退（去掉设备检查）失败：["unknown","own"]，未知设备也能登记 |
| B08 | 0cecb10 (#2) | 被吊销设备的事件流先断开、wipe 帧没送到（services/access） | `services/access/test/stream.pg.prop.test.ts` :: revoking a device delivers its wipe as the last frame, then ends the stream (B08) | 是：手工回退（吊销时在提交前就 events.close）失败：[0,0]，流结束时一帧也没收到，wipe 没送达 |
| B09 | 0cecb10 (#2) | 被拒绝的设备登记的审计记录随回滚丢失（services/access） | `services/access/test/access.pg.prop.test.ts` :: a join refused by the device limit leaves its invite usable and its denial on record; one code joins once (B09, B101) | 是：手工回退（拒绝审计写在被回滚的事务里）失败：[1,[2]]，“every refusal by the device limit is on record” |
| B10 | 0cecb10 (#2) | 策略版本号分配与写策略层不串行（services/access） | `services/access/test/access.pg.prop.test.ts` :: concurrent policy updates: the newest version is the one served, and every device sees versions only rise (B10) | 是：手工回退（去掉 putLayer 的 pg_advisory_xact_lock(727002)）失败：[[2,5,1]]，三个并发更新拿到 41/42/43，库里留下的是 42 |
| B11 | 0cecb10 (#2) | 策略更新可写到不是当前版本的版本层（services/access） | `services/access/test/access.pg.prop.test.ts` :: only the served edition layer can be changed; any other layer is refused and nothing is written (B11) | 是：手工回退（去掉 edition/served 检查）失败：["edition","other"] 被接受并新建了层 |
| B12 | 0cecb10 (#2) | HTTP 关闭前没有结束 SSE 流（services/access） | `services/access/test/stream.pg.prop.test.ts` :: SIGTERM ends a running access process promptly, open device streams and all (B12) | 是：手工回退（main.ts 先 app.close 再 events.stop）失败：[1]，有打开的流时进程收到 SIGTERM 后挂住 |
| B13 | 0cecb10 (#2) | 假企微绑定地址写死（compose 里连不上）（e2e/fake-wecom） | 排除：e2e/测试脚手架修复，不是产品代码的缺陷 | — |
| B14 | 0cecb10 (#2) | access 进程提前退出时 c1 挂住（e2e/c1） | 排除：e2e/测试脚手架修复，不是产品代码的缺陷 | — |
| B15 | 0cecb10 (#2) | 策略规则与版本号分两次读，可能不一致（services/access） | 不可属性测试（回退不可区分）：策略规则与版本号来自同一行；修复前后都只读这一行，构造不出只在回退后失败的输入 | — |
| B16 | 0cecb10 (#2) | 回放期间关闭的 SSE 流没有清理（services/access） | `services/access/test/stream.pg.prop.test.ts` :: a client that leaves during the replay is not kept registered (B16) | 是：手工回退（close 监听在回放之后才注册）失败：[0,1]，回放期间离开的流一直留在 hub 里 |
| B17 | 0cecb10 (#2) | 刷新令牌轮换非原子：签发失败时旧令牌已被消耗（services/access） | `services/access/test/access.pg.prop.test.ts` :: a refresh token is spent exactly when a new grant is issued: a failed grant leaves it usable, a race has one winner (B17) | 是：手工回退（轮换不在一个事务里：去掉 tx，消费与签发各自自动提交）失败：[[{"kind":"failing_grant"}]]，签发失败后旧令牌已被消费；另一次收缩为 [[{"kind":"race"},…]]，两个并发刷新都成功 |
| B18 | 0cecb10 (#2) | SSE 回放与实时事件交错，可能乱序或重复（services/access） | `services/access/test/stream.pg.prop.test.ts` :: a stream sends every event after Last-Event-ID once, in id order, also while events are published during the replay (B18) | 是：手工回退（回放期间的通知直接追赶、去掉游标去重）失败：[0,0,[0,0,0,0,0,0,0,0,0,0]]，同一事件 1420 收到两次 |
| B19 | 0cecb10 (#2) | 同一设备的事件 id 提交顺序不定，迟到/乱序通知会丢事件（如 wipe）（services/access） | `services/access/test/access.pg.prop.test.ts` :: a device's events become visible in id order: a reader never finds an id below one it has already seen (B19) | 是：手工回退（去掉 publish 的按设备 advisory 锁）失败：[[1,1]]，读者先看到较大的 id，较小的 id 后提交 |
| B20 | 0cecb10 (#2) | 设备登记和首个授权不在同一事务（services/access） | `services/access/test/access.pg.prop.test.ts` :: a join whose first grant fails leaves nothing behind: no device, and the invite still works (B20) | 是：手工回退（首个授权移到登记事务之外）失败：[[true,false]]，签发失败后留下一台设备（no stranded device） |
| B21 | 0cecb10 (#2) | 连接池/LISTEN 后台错误使进程崩溃，LISTEN 断开后不追赶（services/access） | `services/access/test/stream.pg.prop.test.ts` :: when the hub's LISTEN connection drops, its streams still get what was published meanwhile (B21) | 是：手工回退（LISTEN 重连后不给各流追赶）＋ pg_terminate_backend 断开监听连接：失败 [0,1]，断线期间发布的事件一直没送达 |
| B22 | 0cecb10 (#2) | 批准/拒绝/吊销的状态、审计、事件不在同一事务（services/access） | `services/access/test/admin.pg.prop.test.ts` :: a device decision lands whole or not at all: state, audit record and events together (B22) | 是：手工回退（决定不在事务里，各语句自动提交）＋审计表上临时触发器 RAISE：失败 ["pending","approve",true]，审计失败后设备仍变成 approved |
| B23 | 0cecb10 (#2) | 回放读取失败的流一直挂在加载状态（services/access） | `services/access/test/stream.pg.prop.test.ts` :: a stream whose replay read fails is closed, and the client resumes from its cursor without a gap (B23) | 是：手工回退（回放读失败不 drop）失败：[1,0]，回放读失败（statement_timeout + 表锁）后流一直不关 |
| B24 | 0cecb10 (#2) | 策略更新与审计、事件不在同一事务（services/access） | `services/access/test/admin.pg.prop.test.ts` :: a policy update lands whole or not at all: the layer, its audit record and policy.updated (B24) | 是：手工回退（putLayer 单独提交）＋审计触发器 RAISE：失败 [1,true]，审计失败后策略层已被改 |
| B25 | 1b7ae86 (#3) | 并发首次获取租约可能两方都成功（services/sync） | `services/sync/test/sync.pg.prop.test.ts` :: of concurrent first acquires of one lease, exactly one wins, at generation 1 (B25) | 是：手工回退（去掉 loadLease 里的 pg_advisory_xact_lock）失败：[2,"A"]，两个并发首次 acquire 都返回 200 |
| B26 | 1b7ae86 (#3) | 非租约持有方可以更新或删除不可变的 bot 表行（services/sync + fake） | `fake/test/fake.prop.test.ts` :: bot changes: the server numbers and attributes every accepted change; non-holders only insert history rows<br>`services/sync/test/sync.pg.prop.test.ts` :: without the bot lease only history inserts are taken; the stream numbers every taken change 1, 2, 3, ... (B26) | 是：手工回退（去掉 op === 'insert'）失败：非持有方 delete memory 行被接受<br>是：手工回退（去掉 op === 'insert'）失败：非持有方对 memory 的 update 被接受 [[{"holder":false,"changes":[{"table":"memory","pk":"0","op":"update",...}]}]] |
| B27 | 1b7ae86 (#3) | 长工作区 id/流路径超过路由参数长度上限（services/sync） | `services/sync/test/sync.pg.prop.test.ts` :: a lease or stream route takes any valid id, up to 128 characters, and a stream path up to 512 (B27) | 是：手工回退（去掉 routerOptions.maxParamLength）失败：91 个字符的工作区 id（加 workspace: 前缀超过 100）被路由 404 |
| B28 | 5a5e051 (#6) | 设备发布事件没有加锁（services/bothost） | `services/bothost/test/app.pg.prop.test.ts` :: publishes to a member's devices never deadlock, and every device gets every event, however a turn and broadcasts interleave (B28) | 是：回退（去掉 dispatch 与 toUser 里的 lockDevices，按 PR #6 内部提交 e0503910 之前的样子）后失败，反例 [2,0,1]：deadlock detected |
| B29 | 5a5e051 (#6) | 有未完成回合时离线提示被清掉（services/bothost） | `services/bothost/test/app.pg.prop.test.ts` :: every offline spell of the active device gets one notice when messages wait on it, whether or not a turn is already out (B29) | 是：回退（已有未完成回合时 dispatch 直接返回，按 e0503910 之前）后失败，反例 [["message","offline","message"]]；该输入作为显式 example 固定跑（随机生成这次没命中） |
| B30 | 5a5e051 (#6) | 过期回合的 Outbox 被接受（services/bothost） | `services/bothost/test/app.pg.prop.test.ts` :: the active device posts outbox only for an open or closed turn of its own instance, never a cancelled or foreign one (B30) | 是：回退（不检查回合归属与状态）失败：[[{"state":"open","mine":false}],0]，别的实例的回合的 Outbox 被接受 |
| B31 | 5a5e051 (#6) | 事件流关闭后设备在线状态丢失（services/access） | `services/access/test/stream.pg.prop.test.ts` :: closing one replica's stream leaves the device present while another replica still streams to it (B31) | 是：手工回退（流关闭时删除在线记录）失败：[false,1]，另一副本仍有流时在线状态被删 |
| B32 | bce2da9 (#7) | 首次时间带毫秒时，重复的各次丢掉毫秒（services/bothost/src/rrule.ts） | `services/bothost/test/rrule.prop.test.ts` :: daily occurrences: the first is `at` itself, every later one is the wall-clock time (DST gaps move forward) | 是：手工回退（去掉 emit 的 + ms）失败：{"tz":"America/New_York","t0":1772953200001,"interval":1} |
| B33 | bce2da9 (#7) | 落在夏令时跳过时段的本地时间没有向后移（services/bothost/src/rrule.ts） | `services/bothost/test/rrule.prop.test.ts` :: daily occurrences: the first is `at` itself, every later one is the wall-clock time (DST gaps move forward) | 是：手工回退（gap 取 Math.min）失败：{"tz":"America/New_York","t0":1772866800000,"interval":1} |
| B34 | bce2da9 (#7) | 引擎帧的 UTF-8 字符跨数据块时被拆坏（services/bothost/src/daily.ts） | `services/bothost/test/engine-wire.prop.test.ts` :: every frame arrives whole and is answered in wire order, however the bytes are cut | 是：手工回退（chunk.toString 逐块解码）失败：[[{"kind":"early","id":"请a"}],[1]] |
| B35 | bce2da9 (#7) | 跨副本接管引擎连接没有认领（services/bothost/src/daily.ts） | `services/bothost/test/engine.pg.prop.test.ts` :: at most one engine per member is attached across replicas, however their hellos interleave (B35) | 是：回退（认领不看别的副本的有效连接）失败：[[1,0,0]]，两个副本上的 hello 都成功 |
| B36 | bce2da9 (#7) | 停 runner 不等正在启动的 runner（services/bothost/src/daily.ts） | `services/orchestrator/internal/daily/stop_prop_test.go` :: TestStopWaitsForAStartingRunnerProp (B36) | 是：回退（Stop 不取 Ensure 的每用户锁）后失败，反例 [stopWhileStarting]：启动中收到的停止被漏掉，runner 继续运行（Go，rapid；编排器替身 executor，其余为真实 Manager） |
| B37 | bce2da9 (#7) | 切到设备后云端 Outbox 仍被发送（services/bothost/src/daily.ts） | `services/bothost/test/engine.pg.prop.test.ts` :: a reply the cloud engine sends goes out only while the cloud runs the bot (B37) | 是：回退（去掉 channel.send 的 active?.kind 判断）后失败，反例 [[true,false]]：切到设备后回复仍为 sent |
| B38 | bce2da9 (#7) | 引擎在 hello 期间挂断时认领不释放（services/bothost/src/daily.ts） | `services/bothost/test/engine.pg.prop.test.ts` :: an engine that hangs up while its claim runs leaves no claim behind: the next engine attaches on any replica (B38) | 是：回退（认领后不检查连接已断）失败：[0,1,false]，下一个引擎在另一副本被拒（-32010 already attached） |
| B39 | bce2da9 (#7) | 引擎帧未按到达顺序处理（services/bothost/src/daily.ts） | `services/bothost/test/engine-wire.prop.test.ts` :: every frame arrives whole and is answered in wire order, however the bytes are cut | 是：手工回退（不排队，直接 handle）失败：hello（库查询 1ms）之后的请求先被回答 |
| B40 | bce2da9 (#7) | runner 套接字路径过长（超过 sun_path 上限）（services/orchestrator） | 不可属性测试：Go 编排器里套接字路径在 Manager.start 内联拼接（需要 executor、网关、文件系统），没有可调用的纯函数 | — |
| B41 | bce2da9 (#7) | Trigger 回执未对设备回合加围栏（services/bothost/src/daily.ts） | `services/bothost/test/engine.pg.prop.test.ts` :: a trigger the cloud engine acknowledges after a switch handed it to a device turn stays with that turn (B41) | 是：回退（引擎回执不看 turn_id）失败：[[1,0],0]，已交给设备回合的 Trigger 被标记为 done |
| B42 | bce2da9 (#7) | 夏令时重叠时段里显式给出的首个时刻被改成较早的那次（services/bothost/src/rrule.ts） | `services/bothost/test/rrule.prop.test.ts` :: the first occurrence of any rule is exactly the instant given, also next to a clock change | 是：手工回退（去掉 dayNo === day0 时返回 first）失败：[{"tz":"Pacific/Auckland","t0":1775311200000},"FREQ=DAILY"] |
| B43 | bce2da9 (#7) | INTERVAL/COUNT 无上界，坏日程拖住调度（services/bothost/src/rrule.ts） | `services/bothost/test/rrule.prop.test.ts` :: INTERVAL and COUNT are bounded integers; anything else is refused | 是：手工回退（去掉 INTERVAL 上界）失败：["INTERVAL","99990"] |
| B44 | bce2da9 (#7) | 解析失败的日程每次扫描都重试（应停放）（services/bothost/src/schedule） | `services/bothost/test/schedules.pg.prop.test.ts` :: a broken schedule is parked and the others still fire, each once (B44) | 是：手工回退（去掉 tick 里计算失败时停放的 try/catch）失败：[[true,false]]，tick 抛出 “FREQ must be DAILY, WEEKLY or MONTHLY”，后面的日程不触发 |
| B45 | bce2da9 (#7) | 本机接管槽位在认领之后才预留（services/bothost/src/daily.ts） | `services/bothost/test/engine.pg.prop.test.ts` :: at most one engine per member is attached across replicas, however their hellos interleave (B35) | 是：复用 B35 属性；回退（把 conns 预留移到认领之后）后失败，反例 [[1,1]]：同一副本上两个 hello 都 ok |
| B46 | 8ac93d1 (#8) | client/delivery 等来源直接交给引擎，真实引擎拒收；回复通道要还原原来源（services/bothost/src/daily.ts） | `services/bothost/test/engine-sources.prop.test.ts` :: every source the engine sees is one it knows; the reply channel maps back to the original | 是：手工回退（toEngine 原样返回）失败：[{"id":" ","source":"client","threads":[],"text":"","human":false}] |
| B47 | 8ac93d1 (#8) | Trigger 自身来源保留（schedule、wecom）时，通道/线程的未知来源没有映射（services/bothost/src/daily.ts） | `services/bothost/test/engine-sources.prop.test.ts` :: every source the engine sees is one it knows; the reply channel maps back to the original | 是：手工回退（保留来源时直接 return t）失败：[{"id":" ","source":"schedule","threads":[],...}] |
| B48 | 8ac93d1 (#8) | 定时 Trigger 任务在客户端主线程回答，而不是在发起它的会话（services/bothost/src/schedule） | `services/bothost/test/schedules.pg.prop.test.ts` :: a timed trigger task is answered in the conversation that asked for it, else in the client main thread (B48) | 是：回退（定时 trigger 一律用客户端 main 线程）后失败，反例 [{source:wecom,thread:a,address:{to:zhangsan}}] |
| B49 | 65e7897 (#9) | data_class_routing 没有收窄允许的组（services/access） | `services/access/test/admin.pg.prop.test.ts` :: resolve answers with the workspace's class now, its routed model groups, and the policy now (B49, B52) | 是：手工回退（allowedGroups 不按 data_class_routing 收窄）失败：[["byo-x"],{"confidential":[]},2,0,false,false] |
| B50 | 65e7897 (#9) | 工作区登记有竞态（services/access） | `services/sync/test/sync.pg.prop.test.ts` :: concurrent registrations of one workspace: one creates it, and its class ends at the strictest asked for (B50) | 是：手工回退（先无锁 SELECT 再 INSERT … ON CONFLICT DO UPDATE）失败：[["public","public"]]，两个并发登记都返回 201 |
| B51 | 65e7897 (#9) | 假端点撤销设备时不撤销 gateway token（fake/server.ts） | `fake/test/fake.prop.test.ts` :: gateway tokens: a grant names FAKE_GATEWAY_URL when set, and stops resolving when its device is revoked | 是：手工回退（去掉设备状态检查）失败：[undefined,[true]]，吊销后 resolve 仍 200 |
| B52 | 65e7897 (#9) | resolve 没读工作区当前分级、没套用本机执行策略（services/access） | `services/access/test/admin.pg.prop.test.ts` :: resolve answers with the workspace's class now, its routed model groups, and the policy now (B49, B52) | 是：手工回退（用签发时的分级、去掉 resolve 时的本机执行检查）失败：[[],{},0,1,false,false]，分级升高后 resolve 仍返回旧分级 |
| B53 | 460ff60 (#10) | 很快结束的本机任务没被报告为 accepted（services/bothost） | `services/bothost/test/engine.pg.prop.test.ts` :: a local task a device accepted is reported accepted, also when it ended before the next poll (B53) | 是：回退（去掉轮询中对 ended 的处理）后失败，反例 ["ended-stopped"]：task.launch 一直没有回答 |
| B54 | 460ff60 (#10) | task.local 在投递开始后才决定（services/bothost） | `services/bothost/test/engine.pg.prop.test.ts` :: the hello result goes out before any request of the host, and offers task.local exactly when a device is online (B54) | 是：回退（task.local 在排定投递之后才决定，按 PR #10 内部提交 7b7f551 之前）后失败，反例 [1,true,false]：replica.apply 先于 hello 结果上线（设备在线查询用测试替身加 1ms 延迟） |
| B55 | 7a571f3 (#11) | 假端点的 gateway-token 授权里没有 gateway_url（fake/server.ts） | `fake/test/fake.prop.test.ts` :: gateway tokens: a grant names FAKE_GATEWAY_URL when set, and stops resolving when its device is revoked | 是：手工回退（bot-gateway-token 去掉 gateway_url）失败：["https://gw.example",[false]] |
| B56 | bf3eab8 (#12) | watchdog 只看工具名不看参数摘要，读五个不同文件被当成原地打转（services/watchdog/src/watchdog.ts） | `services/watchdog/test/judge.prop.test.ts` :: a task is paused for repeating only when the same call (same arguments) came repeatN times in a row | 是：手工回退（key 只看工具名）失败：两条 progress，tool {"name":"read"} 无 args_hash，summary 不同，repeatN=2 |
| B57 | bf3eab8 (#12) | watchdog 暂停不指明 run，任务继续后旧发现会停掉新 run（services/orchestrator + watchdog） | `services/watchdog/test/watchdog.pg.prop.test.ts` :: the watchdog pauses only the run its finding was about: a task resumed meanwhile runs on (B57) | 是：回退（暂停请求不带 expected_run）后失败，反例 [1,1,true]：恢复后的新 run 被停掉 |
| B58 | bf3eab8 (#12) | watchdog 动作失败后从头重试，应答丢失的暂停不被认出、不审计不通知（services/watchdog） | `services/watchdog/test/watchdog.pg.prop.test.ts` :: a pause is made once and its owner told once it is made, however pauses and notices fail, a lost answer included (B58) | 是：两处分别回退：409 时不认已做成的暂停 → 反例 [0,true,0]，动作 skipped、无审计无通知；失败后从头重试 → 反例 [0,false,1]，暂停被再次请求 |
| B59 | bf3eab8 (#12) | 企微重发回调时同一数字回复落到下一个未答的编号问题（services/bothost/src/wecom.ts） | 未写（可在 Postgres 下写，本轮未覆盖）：企微重发回调与编号问题，需要 WecomChannel（Postgres + 企微） | — |
| B60 | bf3eab8 (#12) | 销毁离职成员数据时没删设备事件日志里的 bot 消息副本（services/bothost/src/leave.ts） | `services/bothost/test/leave.pg.prop.test.ts` :: destroying a departed member removes their bot copies from the device event log, keeps revocation and wipe, and touches no one else (B60) | 是：回退（不删 device_events 中的副本）失败：[[{"device":0,"type":"bot.message","text":""}],[],"destroy"]，成员的 bot 消息副本仍在 |
| B61 | bf3eab8 (#12) | join 在查待清理任务前没拿成员行锁，可越过正在提交的离职（services/access） | 不可属性测试（回退不可区分）：join 在查待处理离职前拿成员行锁；之后的 lockInviteIdentity 同样把 join 与离职串行化，撤掉这处修复后结果不变 | — |
| B62 | bf3eab8 (#12) | 离职导出的访问控制：被离职吊销的设备取不到、管理员可随意读（services/access） | `services/access/test/admin.pg.prop.test.ts` :: a leave export goes to the devices the departure revoked, and to administrators only as policy allows (B62) | 是：手工回退（管理员读导出内容不查 memory.admin_access）失败：["none",["approved"],false]，admin_access 为 none 时管理员读到了内容 |
| B63 | bf3eab8 (#12) | e2e 端口与系统临时端口冲突（EADDRINUSE）（e2e） | 排除：e2e/测试脚手架修复，不是产品代码的缺陷 | — |
| B64 | bf3eab8 (#12) | 替身编排器分步改状态，C7 读到中间态（e2e） | 排除：e2e/测试脚手架修复，不是产品代码的缺陷 | — |
| B65 | 106ab19 (#12) | 业务令牌仍可替已离职成员派任务、投递（services/bothost） | `services/bothost/test/app.pg.prop.test.ts` :: a business token acts for no one who has left: no task launch, no delivery; a current member is not refused for it (B65)<br>`services/bothost/test/app.pg.prop.test.ts` :: a task created while its member's departure commits is cancelled and refused (B65) | 是：回退（stillMember 不查 left_at）失败：[true,"task"]，已离职成员的令牌在编排器上建了任务<br>是：回退（建任务后不再查 left_at）失败：[true]，离职提交期间建的任务返回 201、没有取消 |
| B66 | 106ab19 (#12) | 离线提示的切回云端按钮可重复生效，旧卡片能把 bot 从之后选的设备抢走（services/bothost） | `services/bothost/test/app.pg.prop.test.ts` :: each offline notice switches the bot back to the cloud once; a repeated or old press never takes it from a device chosen later (B66) | 是：回退（切回云端不按通知去重）失败：[press 0, device, press 0, …]，旧通知再按一次把 bot 从之后选的设备切走 |
| B67 | 106ab19 (#12) | 重试退避从事务开始时间算，而不是从失败时刻（clock_timestamp）（watchdog / leave / wecom 发送） | `services/bothost/test/leave.pg.prop.test.ts` :: a leave job whose attempt fails backs off from when it failed, not from when its transaction began (B67)<br>`services/watchdog/test/watchdog.pg.prop.test.ts` :: a watchdog step that fails backs off from when it failed, not from when its transaction began (B67) | 是：回退（leave 的 created_at 用 now()）后失败，反例 [150,0,"destroy"]：退避从事务开始算；watchdog 部分见下一行；企业微信发送的同类改动未覆盖<br>是：watchdog 部分：回退（updated_at 用 now()）后失败，反例 [150] |
| B68 | d9bef3f (#12) | wecom 通道消息可发给 bot 主人以外的企微用户（services/bothost/src/wecom.ts） | 未写（可在 Postgres 下写，本轮未覆盖）：wecom 通道收件人限定为 bot 主人，需要 WecomChannel | — |
| B69 | d9bef3f (#12) | 离职前已认证的请求仍可往 bot 变更流写回记录（services/sync） | `services/sync/test/sync.pg.prop.test.ts` :: once a member left and the bot workspace was purged, no push authenticated before can put records back (B69) | 是：手工回退（去掉锁内的 left/device 复查）失败：[[{"table":"memory","pk":"a","op":"insert",...}],1,0]，清除后排队的推送返回 200 并写回记录 |
| B70 | 1c59cf7 (#12) | 按钮/编号的含义在发送之后才落库，发送期间的点击落不了账（services/bothost/src/wecom.ts） | 未写（可在 Postgres 下写，本轮未覆盖）：按钮含义先落库再发送，需要 WecomChannel | — |
| B71 | 1c59cf7 (#12) | 按钮卡片丢掉消息里的深链（纯文本渲染保留）（services/bothost/src/wecom.ts） | `services/bothost/test/wecom-render.prop.test.ts` :: cards and numbered text show every deeplink and exactly the settleable choices | 是：手工回退（sub_title_text 去掉 links）失败：消息 {"text":"","actions":[{"kind":"deeplink","label":" ","url":"http://a.aa"}]} |
| B72 | 1c59cf7 (#12) | 在 Alcove 里已答的编号问题仍被当成当前未答的问题（services/bothost/src/wecom.ts） | 未写（可在 Postgres 下写，本轮未覆盖）：已答编号问题，需要 WecomChannel | — |
| B73 | 21d7fdb (#12) | 企微发送期间持锁，与离职清理跨连接互等；中断的发送不重新排队（services/bothost/src/wecom.ts） | 未写（可在 Postgres 下写，本轮未覆盖）：企微发送不持锁、中断重排队，需要 WecomChannel | — |
| B74 | 21d7fdb (#12) | 超过九个选项的编号问题无法回答（只认一位数）（services/bothost/src/wecom.ts） | 未写（可在 Postgres 下写，本轮未覆盖）：两位数编号解析是 WecomChannel 类内（wecom.ts:496）的内联正则，需要 WecomChannel（Postgres + 企微） | — |
| B75 | 0f1a232 (#13) | 卡片退化为编号文本时提示仍是 card 模式，期间回的数字进了引擎（services/bothost/src/wecom.ts） | 未写（可在 Postgres 下写，本轮未覆盖）：卡片退化为编号文本，需要 WecomChannel | — |
| B76 | 0f1a232 (#13) | 成员离职后引擎排队的写入（日程、本机任务）仍会落库（services/bothost/src/daily.ts + leave.ts） | `services/bothost/test/engine.pg.prop.test.ts` :: once a member has left, nothing the engine asks to store for them is stored, however it was queued (B76) | 是：回退（member() 不再检查 left_at）后失败，反例 [0,1]：离开后的 schedule.set 返回 ok |
| B77 | cf2d1a2 (#13) | 日程 tick 先锁日程行再要成员锁，与 schedule.set 死锁（services/bothost/src/schedule） | `services/bothost/test/schedules.pg.prop.test.ts` :: an owner whose bot lock someone holds is skipped for the pass; everyone else's reminders fire (B77) | 是：手工回退（恢复旧顺序：先 FOR UPDATE SKIP LOCKED 锁日程行，fire 里再要成员锁）失败：[[{"held":true,"count":1}]]，成员锁被别人持有时整个 tick 卡住超过 3 秒 |
| B78 | f252922 (#14) | serve.ts 启动期间收到 SIGTERM 不清理（e2e/serve.ts） | 排除：e2e/测试脚手架修复，不是产品代码的缺陷 | — |
| B79 | 91a9a90 (#14) | serve.ts 写变量文件失败时不停环境（e2e/serve.ts） | 排除：e2e/测试脚手架修复，不是产品代码的缺陷 | — |
| B80 | 4b8ab4b (#15) | 总 bot 握手没有 observedSources，真实引擎忽略所有群消息（services/bothost/src/daily.ts） | `services/bothost/test/engine.pg.prop.test.ts` :: the hello tells an engine what it is: the org bot observes group sources; a member's engine is the cloud primary (B80, B139) | 是：回退（去掉组织机器人 hello 的 observedSources）后失败，反例 [true,0] |
| B81 | d4d173c (#15) | fork/Dependabot PR 上 c6-engine 必然失败（.github/workflows） | 排除：CI 工作流修复 | — |
| B82 | 39d7979 (#17) | 按钮回报发给已不在跑这个 bot 的云端引擎（services/bothost/src/daily.ts） | `services/bothost/test/engine.pg.prop.test.ts` :: a click the engine asked to hear of reaches the engine only while the cloud runs the bot, and waits until then (B82) | 是：回退（去掉点击循环的 cloudActive 检查）后失败，反例 [false]：机器人在设备上时 action.settled 仍发给云端引擎 |
| B83 | 39d7979 (#17) | confirm-engine 测试辅助函数在轮询条件里自增计数（e2e/confirm-engine.ts） | 排除：e2e/测试脚手架修复，不是产品代码的缺陷 | — |
| B84 | cd0fb40 (#17) | confirm-engine 假定工具返回值与卡片同时到达（CI 偶发）（e2e/confirm-engine.ts） | 排除：e2e/测试脚手架修复，不是产品代码的缺陷 | — |
| B85 | 1307e0e (#18) | serve.ts 网关地址写死（e2e/serve.ts） | 排除：e2e/测试脚手架修复，不是产品代码的缺陷 | — |
| B86 | 94a9f55 (#18) | C7 未去掉推送时段，夜间必然失败（e2e/c7.ts） | 排除：e2e/测试脚手架修复，不是产品代码的缺陷 | — |
| B87 | aeb7856 (#21) | 引擎一直连着时 bot 切回云端，回放完不结束追赶，提醒一直不发（services/bothost/src/daily.ts） | `services/bothost/test/engine.pg.prop.test.ts` :: when the bot comes back to the cloud while its engine stays attached, the replay ends the catch-up (B87) | 是：回退（去掉 `\|\| back`）后失败，反例 [1]：切回云端后 catch_up 一直为 true |
| B88 | 7a5e90e (#22) | 在线切换后对方把同一条一次性提醒再发一遍（handOver 未补交）（services/bothost/src/daily.ts） | `services/bothost/test/engine.pg.prop.test.ts` :: a hand-over to a device first has an engine hear every reminder fired without one, starting one if none is attached (B88) | 是：回退（去掉 handOver 里“有未听到的 bot_schedule_fired 就先启动引擎并等它听到”这一段）后失败，反例 [1,false,0]：一条无引擎时触发的提醒，交接直接结束、没启动 runner，引擎从未收到 schedule.fired；编排器为测试替身，收到 POST /internal/v1/daily/u 后让一个线格式替身引擎连上 |
| B89 | f3d2364 (#23) | 离职导出含 NUL 的会话事件写不进 jsonb，退出任务一直失败（services/bothost/src/leave.ts） | `services/bothost/test/leave.pg.prop.test.ts` :: the leave export keeps every conversation event as it was, NUL characters included, and the job finishes (B89) | 是：回退（会话事件原样写入 jsonb）失败：[[{"type":"user","text":"\u0000","n":0}]]，任务报 unsupported Unicode escape sequence 一直未完成 |
| B90 | f3d2364 (#23) | 清除 bot 工作区后 watchdog 旧游标跳过重新加入成员的新流（services/sync） | `services/sync/test/sync.pg.prop.test.ts` :: a purge starts the bot workspace over: the stream at seq 1 and the watchdog's projection of it gone, others untouched (B90) | 是：手工回退（DELETE /v1/sync/bot 不再清 watchdog 游标/Ticket/提醒）失败：[1,0,0]，清除后旧游标还在（the watchdog will read the new stream from its start） |
| B91 | f3d2364 (#23) | confirm-engine 在旧引擎上把会话日志一步记为失败（e2e/confirm-engine.ts） | 排除：e2e/测试脚手架修复，不是产品代码的缺陷 | — |
| B92 | f3d2364 (#23) | bothost 恢复后补发过时的 Ticket 提醒（services/watchdog） | `services/watchdog/test/watchdog.pg.prop.test.ts` :: a quiet-ticket notice the bot host could not take goes out later only while the same quiet spell goes on (B92) | 是：回退（去掉 goesOn 检查）后失败，反例 ["deleted",1]：Ticket 已删除仍补发提醒 |
| B93 | f3d2364 (#23) | watchdog 投影锁外读流 head，游标可能越过没读到的行（services/watchdog） | `services/watchdog/test/watchdog.pg.prop.test.ts` :: a member's stream purged while the watchdog projects others is projected from its new start: no new row is skipped (B93) | 是：回退（head 取自锁外的 behind 查询、游标一律写成该 head，即 PR #23 内部提交 8bae38e 之前）后失败，反例 [1,1,0]：old=1 时旧流 head=2，清除后新流只有 1 行，游标却被写到 2，新流第 2 行起会被跳过；交错点：用一个持有者事务锁住先被投影成员的 watchdog_bot_tickets 行（等待只靠数据库），期间用 sync 自己的 DELETE /v1/sync/bot 清除另一成员 |
| B94 | f3d2364 (#23) | sync 读会话日志时先把整页读进内存再截断（services/sync） | 不可属性测试（输出相同，修复是省内存的防御性改动）：sync 读会话日志时，旧代码把全部事件读进 Node，再取累计字节不超过 1 MiB 的最长前缀（第一条总保留）；新 SQL（PR #23 内的提交 8bae38e）用窗口函数在库里算累计字节，只返回 `n=1 OR 累计 <= 预算` 的行。`bot_log.event` 是 text、库编码是 UTF8，所以 `octet_length` 与 Node 的 `Buffer.byteLength` 相同；累计值单调不减，满足条件的行正好是同一个前缀。所以返回值完全相同，区别只在超出预算的事件不再读进内存。属性测试比较不出修复前后的差别，因此不写。 | — |
| B95 | 458233c (#24) | 引擎退出时写 stdin 的 EPIPE 让 serve.ts 崩溃（e2e/real-engine.ts） | 排除：e2e/测试脚手架修复，不是产品代码的缺陷 | — |
| B96 | d0265f7 (#25) | 取消云端任务失败时本机任务也已记为结束（services/bothost/src/daily.ts） | `services/bothost/test/engine.pg.prop.test.ts` :: stopping a local task that runs as a cloud task ends it only once the cloud task is cancelled (B96) | 是：回退（取消云任务前先 end）后失败，反例 [[502]]：取消失败时任务已记为 ended |
| B97 | ed2ac2e (#25) | 云端任务从快照继续后本机任务仍是 ended，task.stop 停不了沙盒（services/bothost/src/cloudtask.ts） | `services/bothost/test/cloudtask.prop.test.ts` :: the local task follows the cloud task's last end or resume; an engine stop is final | 是：git show ed2ac2e -- cloudtask.ts \| git apply -R 失败：[{"kind":"batch","types":["finished"]},{"kind":"batch","types":["resumed","started"]}] |
| B98 | d0265f7 (#25) | e2e 假模型把同一状态的两条 worker 报告当成一件事（e2e） | 排除：e2e/测试脚手架修复，不是产品代码的缺陷 | — |
| B99 | 27720b7 (#26) | e2e 假模型报完结果后不解开 Ticket 跟随的线程（e2e/serve.ts） | 排除：e2e/测试脚手架修复，不是产品代码的缺陷 | — |
| B100 | d16926f (#28) | 邀请码列表先取 500 条再按状态过滤，更早的可用码列不出来（services/access） | `services/access/test/access.pg.prop.test.ts` :: the invite list filters by state before it takes its page, in newest-first order (B100) | 是：手工回退（先取 limit 条再在内存按 state 过滤）失败：[["expired","open"],"expired",1]，较早的 expired 码列不出来 |
| B101 | d16926f (#28) | 设备数上限拒绝时事务提交（邀请码被用掉）（services/access） | `services/access/test/access.pg.prop.test.ts` :: a join refused by the device limit leaves its invite usable and its denial on record; one code joins once (B09, B101) | 是：手工回退（超限时事务正常提交、事务外再回 403）失败：[1,[2]]，被拒的加入把邀请码用掉了 |
| B102 | 4472f04 (#29) | 企微长连接对方不回关闭帧时连接卡在 CLOSING 并占着锁（services/bothost/src/aibot.ts） | 未写（依赖已装好，可写，本轮按要求未覆盖）：要真实 ws WebSocket 的关闭握手超时；ws 现已按锁文件从 registry.npmjs.org 装上 | — |
| B103 | 4472f04 (#29) | 关闭超时后底层 TCP 连接泄漏（services/bothost/src/aibot.ts） | 未写（依赖已装好，可写，本轮按要求未覆盖）：要真实 ws WebSocket 的关闭握手超时；ws 现已按锁文件从 registry.npmjs.org 装上 | — |
| B104 | 57c5e59 (#30) | 卡片重发遇 42014 被当成不支持卡片，又发一遍文字（services/bothost/src/wecom.ts） | 未写（可在 Postgres 下写，本轮未覆盖）：42014 时卡片重发的处理，在 WecomChannel 发送重试里（Postgres 发送队列 + 企微 API 替身） | — |
| B105 | 57c5e59 (#30) | 42014 时提示被改成文字模式（services/bothost/src/wecom.ts） | 未写（可在 Postgres 下写，本轮未覆盖）：42014 时提示模式，同上，需要 WecomChannel | — |
| B106 | e80c7b1 (#31) | e2e 读真实机器人凭据前已建库，失败时遗留；日志里 BotID/Secret 未打码（e2e/serve.ts） | 排除：e2e/测试脚手架修复，不是产品代码的缺陷 | — |
| B107 | 7feda6f (#34) | 等待评审或人工输入的项目 Worker 被 watchdog 判为停滞（services/watchdog/src/watchdog.ts） | `services/watchdog/test/judge.prop.test.ts` :: a task is paused for stalling only when nobody but the task is to move next ... | 是：git show 7feda6f -- watchdog.ts \| git apply -R 失败：最后一条 report state=ready，60 秒前，stallS=60 |
| B108 | 28e1a61 (#34) | 改派丢失已有交付轮次，排队的冲突检查点错误（services/project） | `services/project/test/issues.pg.prop.test.ts` :: a file Issue's next round never takes a round an earlier dispatch reserved, and the checkpoint and proposal of one round agree (B108)<br>`services/project/test/checkpoints.pg.prop.test.ts` :: a queued file checkpoint is repaired onto a round no earlier generation or delivery reserved (B108) | 是：回退（nextRound 对 file 不再走 nextFileRound，只数 deliveries）后失败，反例 [{delivered:0,last:checkpoint}×2]：第 2 代拿到第 1 代已预留的第 1 轮；只覆盖分配函数，jobs.ts 中已排队检查点的修复未覆盖<br>是：jobs.ts 一半：回退（认领时只写 task_id/run，不修轮次，即 28e1a61 之前）后失败，反例 [0,1,1]（earlier=0, delivered=1, queued=1）：排队检查点留在第 1 代交付已占的第 1 轮；运行真实 startJobs 循环 |
| B109 | 23581fa (#34) | 升级后不再关联本代已落库的文件版本（services/project） | `services/project/test/checkpoints.pg.prop.test.ts` :: a queued file checkpoint stays with the proposal its task already persisted this generation, on whatever round (B109) | 是：回退（只认检查点自身轮次上的提案，模拟 23581fa 之前的 CASE 写法：p.round BETWEEN 1 AND greatest($3,$6) 改为 p.round = $3）后失败，反例 [0,0,2,1]：任务已落库在第 1 轮的提案被丢下，检查点挪到第 2 轮 |
| B110 | 78e0175 (#34) | 暂停/恢复项目代码任务时丢失私有 Git 工作树（services/orchestrator） | 不可属性测试：Go 编排器暂停/恢复要真实 executor（沙盒）与 Git 工作树 | — |
| B111 | b45b9c9 (#34) | 改派时旧 PR 不退役，交付轮次不按分支头变更记录（services/project/src/gitea-sync.ts） | `services/project/test/gitea.pg.prop.test.ts` :: every change of the PR head records a new delivery round, also when the head returns to an earlier commit (B111)<br>`services/project/test/gitea.pg.prop.test.ts` :: on reassignment the previous generation's PR is retired once Gitea shows it is no longer open, and none of it reaches the new generation (B111) | 是：回退（交付轮次按 PR+提交去重）失败：[[1,0]]，head 0→1→0 只记了两轮<br>是：回退（不判断旧代已被取代）失败：["merged",false]，旧代 PR 记为 merged 而不是 superseded |
| B112 | d1f6ea5 (#34) | 旧运行的待处理检查点不退役，最新文件报告不恢复（services/project） | `services/project/test/checkpoints.pg.prop.test.ts` :: a checkpoint pinned to a run its task left is retired, and the ticket's latest ready file report is reserved again (B112) | 是：回退（retireObsolete 不退役任何检查点，相当于 d1f6ea5 之前没有退役）后失败，反例 ["resumed",false]：任务已进入第 2 轮运行，钉在第 1 轮的检查点一直排着不退役；运行真实 startJobs 循环，Ticket 经 bot_changes 与 project_bot_cursor 种入 |
| B113 | 1824798 (#34) | 云端项目报告不等真实副本确认，Sync 冲突不回传（services/bothost） | `services/bothost/test/engine.pg.prop.test.ts` :: a project task update is taken as delivered only once the engine says it replicated it; the rest stay queued, in order (B113)<br>`services/bothost/test/engine.pg.prop.test.ts` :: the rows the change stream refused from the cloud engine go back to it with the stream's version, after one fresh lease (B113) | 是：第 (1) 部分：整体回退（不带 requireReplica、不看 replicated、retry 照抛）后失败，反例 [["replicated"]]（未要求引擎先复制）；只回退 replicated 判断与 retry 处理后失败，反例 [["unreplicated"]]：引擎只存未复制的更新被确认出队。项目桥用真实 registerProject（挂在独立 Fastify 实例上）接入第三个 DailyHost<br>是：第 (2) 部分：回退（replica.push 只回 {ok:true}，冲突只记日志）后失败，反例 [[3,[0],false,[]]]：3 条变更中第 0 条被流拒绝、无法续租时，引擎没拿到 restore；sync 为测试替身 |
| B114 | 6ca9a68 (#34) | 从公开任务卡恢复项目快照时不校验当前派工（services/bothost） | `services/bothost/test/app.pg.prop.test.ts` :: a project task resumes from its task card through the project endpoint, and only while its dispatch is current (B114) | 是：真实 bothost buildApp + inject，项目任务经 /v1/tasks/:id/resume 恢复；种子含已接受的云端派单 offer。回退（resume 路由里 `if (project) {` 改为 `if (false && project) {`，即项目任务也走普通恢复）→ 失败，反例 ["none"]（派单仍有效时也没经项目端点恢复记录的 run）；恢复修复 → 通过。 |
| B115 | fbe4c77 (#34) | 撤回不持久化，上游自动合并不取消、关联 PR 不关闭（services/project/src/gitea-sync.ts） | `services/project/test/gitea.pg.prop.test.ts` :: withdrawing a code Issue persists: its PR waits for Gitea to close it, then retires (a merge that won the race is shown) (B115) | 是：两处分别回退：同步对 closed 的 Issue 直接返回，失败 [0,"closed"]（PR 关闭后仍未退役）；撤回时不标 gitea_retirement_pending，失败 [0,"closed"]（返回 200 而不是 202） |
| B116 | 8894d34 (#34) | 同一提交的 CI 恢复后看板不按当前评审意见更新（services/project/src/gitea-sync.ts） | `services/project/test/gitea.pg.prop.test.ts` :: when CI on the same commit turns green again, the board returns to review with the state the current reviews give (B116) | 是：回退（去掉 CI 恢复后的 review_ready）失败：[["failure","success"],false]，CI 变绿后 Issue 仍停在返工 |
| B117 | 459e9c3 (#35) | 看板登录票据可在别的浏览器兑换（转发的链接可登录）（services/access + project） | `services/project/test/web-session.pg.prop.test.ts` :: a sign-in ticket signs in only the browser that started that sign-in; a forwarded link signs in no one (B117) | 是：回退（兑换票据不比对 nonce_hash）失败：[[[0,0],[0,0,0],1]]，浏览器用不属于它当前登录的票据登录成了 m4 |
| B118 | 459e9c3 (#35) | 吊销最后一台设备后再批准新设备，旧网页会话复活（services/project） | `services/project/test/web-session.pg.prop.test.ts` :: once a member's last approved device is revoked, their web session stays dead, also after a new device is approved (B118) | 是：回退（吊销时只吊销绑定该设备的会话）失败：[1,[revoke,approve,revoke]]，吊销最后一台设备再批准新设备后旧 Cookie 又能用 |
| B119 | 459e9c3 (#35) | 没配 CLOISTER_WEB_BOARD_URL 时仍接受会话 Cookie（services/project） | `services/project/test/web-session.pg.prop.test.ts` :: without the web board configured, no session cookie authenticates; with it, a live one does (B119) | 是：回退（不看 webBoardUrl 就读会话 Cookie）失败：[false,true]，没配看板时有效 Cookie 仍通过 |
| B120 | 459e9c3 (#35) | 看板页面竞态：迟到的加载/差异结果覆盖当前页，草稿丢失等（services/project/web） | 不可属性测试：前端看板页面竞态（浏览器端异步加载），仓库没有前端测试运行器 | — |
| B121 | f258491 (#36) | 发布在构建与备份后不再核验，撤回时丢现网版本（deploy/） | 排除：部署脚本/反代配置修复 | — |
| B122 | d016cbb (#37) | 公网验收仍期望停用的代码授权回调返回 400（deploy/ 验收脚本） | 排除：部署脚本/反代配置修复 | — |
| B123 | 9c88b8d (#41) | 发布切换时上游短暂不可用被当成无效授权，合法刷新令牌被撤销（services/cloister-mcp） | `services/gitea-mcp/test/oauth-refresh.prop.test.mjs` :: a refresh token stays usable until a rotation commits; spent tokens and races end the grant<br>`services/cloister-mcp/test/token-refresh.prop.test.mjs` :: over the token endpoint, a refresh token stays usable until a rotation commits; denial and replay end the grant (B123) | 是：手工回退（readRefresh 改回先消费、rotate 改回直接签发，即旧的 take→finish）失败：[{"kind":"refresh","outcome":"unavailable"}]<br>是：真实代码（auth.mjs installAuth + express + MCP SDK token handler，经 HTTP；看板为测试替身）：回退（readRefresh 先消费、rotateRefresh 直接签发）后失败，反例 [[{kind:refresh,outcome:unavailable},{kind:replay}]]：看板暂不可用时刷新令牌已被消费，回 invalid_grant 而不是 temporarily_unavailable。原 store 级测试在装上真实 SDK 后（替身自动不生效）同一回退也失败 |
| B124 | 23f0862 (#45) | 人工 PR 改了目标分支后仍被认作交付（services/project/src/gitea-sync.ts） | `services/project/test/gitea-pr.prop.test.ts` :: a PR is the delivery only on the recorded branch pair; a human PR keeps the base it was discovered with | 是：手工回退（human 行不核对 base）失败：人工行 base=release/1.0，PR base 改成 main 仍被认作交付 |
| B125 | a8c10d6 (#45) | task.launch 带 executor/worktree 被契约 additionalProperties:false 整条拒掉（contracts/v1 + bothost） | `contracts/test/schemas.prop.test.ts` :: task.launch: the Router's executor, worktree and project block are accepted, other fields still refused | 是：手工回退（删 executor/worktree 属性）失败：带 worktree {"name":"A"} 的 launch 被拒 |
| B126 | a1ed47a (#45) | task.launch 带 project 字段被拒（contracts/v1 + bothost） | `contracts/test/schemas.prop.test.ts` :: task.launch: the Router's executor, worktree and project block are accepted, other fields still refused | 是：手工回退（删 project 属性）失败：带 project {projectId,issueId,generation:1} 的 launch 被拒 |
| B127 | a89af22 (#45) | 契约 project_command 的 issue.assigned 不认 primary，设备派单被拒收（contracts/v1） | `contracts/test/schemas.prop.test.ts` :: issue.assigned: a dispatch to the device or the cloud (primary) is accepted | 是：手工回退（删 primary）失败：primary="device" 的 issue.assigned 被拒 |
| B128 | a89af22 (#45) | 派到设备的代（dispatch_device，无 offer）被判 superseded 丢弃（services/project + bothost） | `services/project/test/dispatch.pg.prop.test.ts` :: every generation dispatched to a device reaches the bot host, and every command it takes is a human:false Trigger of the org bot, once (B128, B136) | 是：project 一半：回退（outbox 只认接受了的云端 offer，dispatch_device 分支恒假）后失败，反例 [[true,false]]：派到设备的第 1 代 issue.assigned 被记为 superseded；bothost 一半：回退 currentCloud 同样分支后失败，反例 [[true]]：bothost 不记录派工、成员的 bot 收不到。端到端：project 的 buildApp+startJobs 经 HTTP 发到真实监听端口的 bothost buildApp |
| B129 | a89af22 (#45) | 新部署策略取契约示例的 default_primary: cloud，首台设备不成为主力（contracts/v1/examples） | 不可属性测试：契约示例 JSON 里的一个静态取值（default_primary），不是一类输入，没有可泛化的性质 | — |
| B130 | 3f3bce4 (#45) | 人工 PR 发现时预填 head，首次同步不发 opened、不登记交付单（services/project/src/gitea-sync.ts） | `services/project/test/gitea.pg.prop.test.ts` :: a PR a member opens is discovered and its first sync announces it (opened, once) and records its delivery (B130) | 是：回退（发现时预填 head sha）失败：[0]，没有发出 opened |
| B131 | 9d2e32a (#45) | 没配服务令牌时 buildApp 启动即崩溃（services/project/src/app.ts） | `services/project/test/service-token.prop.test.ts` :: a request is a service call exactly when it carries the configured, non-empty service token | 是：git show 9d2e32a -- app.ts \| git apply -R 失败：[undefined,["Bearer "]]（buildApp 抛异常） |
| B132 | 696dffb (#45) | 设备文件交付缺 proposal 身份不能晋升；迟到的 return 决定作用于新 Ticket（services/project） | `services/project/test/projection.pg.prop.test.ts` :: a device file delivery takes its proposal onto the delivery's round with the proposal's identity, so approval promotes it (B132)<br>`services/project/test/projection.pg.prop.test.ts` :: a late return decision unassigns the Issue only for the Ticket and Trigger it was made for (B132) | 是：设备经真实 file-delivery 端点提交清单，ticket 行的 ready 报告点名该 proposal，真实 projectChanges 形成交付，创建者经 reviews 端点要求修改/批准。回退（去掉 proposal 改轮次的 UPDATE 和 reference 里的 task_id/assignment_id/run/device）→ 失败，反例 [0,false,1]（projection 抛 proposal no longer available，交付整个回滚）；恢复 → 通过。<br>是：回退（return 查询不再限定 ticket_id 与 trigger_id）→ 失败，反例 ["awaiting",false,false]（给旧 Ticket/旧 Trigger 的 return 把当前派单撤了）；恢复 → 通过。 |
| B133 | 4962491 (#45) | 子 Issue 不带仓库、创建者不是确认人；依赖未完成时被解除阻塞；CI 视图分页键错（services/project） | `services/project/test/issues.pg.prop.test.ts` :: the CI board view pages through every PR record exactly once, by issue and generation (B133)<br>`services/project/test/issues.pg.prop.test.ts` :: a sub-Issue an engine proposes keeps the dispatch's repository, and whoever confirms it becomes its creator (B133)<br>`services/project/test/issues.pg.prop.test.ts` :: confirming or reassigning an Issue whose blockers are unfinished keeps it blocked and offers it to no one (B133) | 是：(1) 回退为按不存在的 id 分页后失败，反例 [[],1,false]：视图返回 500<br>是：(2) 两处分别回退：提议不带 repo → 反例 ["code","owner"]，代码类子 Issue 提议 500；确认时不改 creator → 同反例，creator 仍是引擎<br>是：(3) 回退（去掉 confirm/assign 的 holdBlocked）后失败，反例 [["blocked","completed"],"confirm"]：前置未完成仍被 offer |
| B134 | de2071c (#45) | PR 的必需 CI 一律取 main 的保护规则，不按目标分支（services/project/src/gitea-client.ts） | `services/project/test/gitea-pr.prop.test.ts` :: the required CI is the protection of the branch the PR targets | 是：手工回退（一律取 /branches/main）失败：base=release/1.0 |
| B135 | 947dcb0 (#45) | 派工先交接租约再校验 Issue；云端在用时首台设备抢主力；plan.update 形状不对（services/bothost） | `services/bothost/test/app.pg.prop.test.ts` :: a dispatch for a project Issue that is refused leaves the workspace lease with the device: the Issue is checked before the lease moves (B135)<br>`services/bothost/test/app.pg.prop.test.ts` :: a member's first device becomes primary only when their cloud bot has not run yet (B135)<br>`services/bothost/test/engine.pg.prop.test.ts` :: a queued project plan.update reaches the cloud engine as { id, change } of the dispatch Ticket; lifecycle commands keep their params (B135) | 是：只取被拒的情形（非本人 → 403，本人但未开始/已结束 → 409），断言租约从未 transfer。回退（把 Issue 检查挪到 handover 之后）→ 失败，反例 [["pending",false]]（403 但租约已被移走）；恢复 → 通过。被接受的情形另见下面的 NEW BUG。<br>是：回退（bot.ts `result.fresh && !result.cloudInUse` 改为 `result.fresh`）→ 失败，反例 ["runner"]（云端 bot 已在跑，第一台设备仍被设为主力）；恢复 → 通过。<br>是：按 projectControl 的写法排入 bot_triggers 的项目控制命令，由真实 DailyHost flush 发给假引擎 socket。回退（daily.ts 三元式换成 `control.params`）→ 失败，反例 [[{method:plan.update,ticket:tkt_a,change:{kind:return,reason:blocked},applied:false}]]（引擎收到的是 expectedTicketId 等原参数）；恢复 → 通过。 |
| B136 | 51adef8 (#45) | 项目变更 Source 没有接到总 bot（services/bothost） | `services/project/test/dispatch.pg.prop.test.ts` :: every generation dispatched to a device reaches the bot host, and every command it takes is a human:false Trigger of the org bot, once (B128, B136) | 是：回退（去掉命令处理里 bot.route(ORG_BOT, orgBotTrigger) 这一行）后失败，反例 [[true]]：bothost 接收了 issue.assigned，总 bot 却没有对应的 human:false Trigger |
| B137 | 973dc89 (#45) | 公网反代不转发 /v1/org/knowledge（deploy/） | 排除：部署脚本/反代配置修复 | — |
| B138 | e1b12ea (#45) | C9 未去掉推送时段，夜间失败（e2e/c9.ts） | 排除：e2e/测试脚手架修复，不是产品代码的缺陷 | — |
| B139 | 1f5e190 (#46) | 成员云端引擎握手缺 primary: cloud，项目 Issue 不过开工关（services/bothost/src/daily.ts） | `services/bothost/test/engine.pg.prop.test.ts` :: the hello tells an engine what it is: the org bot observes group sources; a member's engine is the cloud primary (B80, B139) | 是：回退（去掉成员 hello 的 primary: 'cloud'）后失败，反例 [false,0] |
| B140 | 149d5ca (#47) | 独立看板登录回跳不核对；并发切换无重试提示（services/cloister-mcp / project） | 未写（依赖已装好，可写，本轮按要求未覆盖）：独立看板登录回跳与并发切换重试，在 cloister-mcp 的 auth.mjs；express 与 SDK 现已装上 | — |
| B141 | 248a405 (#49) | 桌面 MCP 的 HTTPS 回环、[::1]/localhost 回环和精确登记的应用回调被拒（services/cloister-mcp/auth.mjs） | `services/cloister-mcp/test/redirect-policy.prop.test.mjs` :: loopback callbacks over HTTP or HTTPS and exactly registered app callbacks are accepted; nothing else is<br>`services/cloister-mcp/test/redirect-policy.prop.test.mjs` :: registration over HTTP: accepted callbacks register, a refused one answers invalid_redirect_uri, a bad list invalid_client_metadata (B141, B142) | 是：两处手工回退均失败：回环只认 http → "https://localhost/" 被拒；不读 native 登记 → 已登记的 "a-:/~" 被拒<br>是：真实代码（express + MCP SDK 从 npmjs 按锁文件 sha512 安装）经 HTTP 注册：回退回环只认 http 后失败，反例 [[],[{"u":"https://localhost/","ok":true}],false]；回退不读 native 登记后失败，反例 [["a+:/-"],[{"u":"http://localhost/","ok":true}],true] |
| B142 | df3000a (#49) | DCR 回调不合规时只回 invalid_client_metadata，WorkBuddy 不会改用回环重试（services/cloister-mcp/auth.mjs） | `services/cloister-mcp/test/redirect-policy.prop.test.mjs` :: a refused callback is invalid_redirect_uri; missing, empty or too many callbacks are invalid_client_metadata<br>`services/cloister-mcp/test/redirect-policy.prop.test.mjs` :: registration over HTTP: accepted callbacks register, a refused one answers invalid_redirect_uri, a bad list invalid_client_metadata (B141, B142) | 是：git apply -R 不再干净；手工回退（回调不合规也回 InvalidClientMetadataError）失败：["http://localhost//../x","http://localhost/"]<br>是：真实代码经 HTTP 注册：回退（不合规回调也回 InvalidClientMetadataError）后失败，反例 [[],[{"u":"javascript:/alert","ok":false}],false]：响应 error 为 invalid_client_metadata 而非 invalid_redirect_uri |
| B143 | 248a405 (#49) | 成员确认页私有协议来源显示错、form-action 未放行回调（services/cloister-mcp） | 未写（依赖已装好，可写，本轮按要求未覆盖）：成员确认页来源显示与 form-action，在 cloister-mcp 的 auth.mjs；express 与 SDK 现已装上 | — |
| B144 | 8efaef7/06a0353 (#50) | 契约检查不强制 $id/SemVer/新对象向前兼容，unevaluatedProperties 闭包漏查（contracts/check） | 排除：契约检查工具（contracts/check）本身的修复，属于 CI 检查 | — |
| B145 | f8af864 (#51) | 云端 daily 回合进程的 gateway.token 被 resolve 一律 401（services/access） | `services/access/test/gateway.pg.prop.test.ts` :: a cloud daily runner's gateway.token resolves to the member's active cloud bot, and nothing else does (B145) | 是：两处分别回退：resolve 不认云端 runner 令牌 → 反例 [{}]，合法令牌 401；本机开关也拦云端 → 反例 [{localOff:true}]，403（该输入作为显式 example 固定跑，随机生成命中率低） |
| B146 | 668d4cd (#52) | MCP 授权页样式（纯样式）（services/cloister-mcp） | 排除：纯样式 | — |
