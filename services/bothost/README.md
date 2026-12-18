# services/bothost

Cloister bot host（SPEC 3.3）。已实现：云端任务（对外 `/v1/tasks`，任务事件作为 `task.event` 推到设备事件流）；日常 bot 的宿主部分（contracts v1 api.md "日常 bot"：BotInstance 注册与切换、客户端消息与成员间投递两个 Source、按激活实例串行交付回合、Outbox 分发、按钮落账）；云端 daily 回合进程的宿主端（Dovetail daily-tools 宿主接口 v1：唤醒、交付、Outbox、空闲退出）与宿主侧日程；企微通道（单聊对话、推送、按钮落账、熔断）；总 bot（企微群消息，只观察）；watchdog 暂停任务后的 Trigger 与通知；成员退出后的云端数据导出与销毁。还没做：bot 工作区从云端回合进程到 sync 的复制（设备一侧的推送与冲突交还在 sync 里已有）、企微通讯录同步、非文字的企微消息。

## 运行

```sh
npm install                      # 仓库根目录，Node ≥ 22.18
DATABASE_URL=postgres://... CLOISTER_SERVICE_TOKEN=... CLOISTER_SIGNING_PUBLIC_KEY="$(cat signing_pub.pem)" \
CLOISTER_ORCHESTRATOR_URL=http://orchestrator:8082 CLOISTER_SYNC_URL=http://sync:8081 npm run bothost
```

单机部署见 [`deploy/compose`](../../deploy/compose/README.md)，企微的两种接法见[接企业微信](../../docs/wecom.md)。与 access、sync、orchestrator 共用一个 Postgres 库，迁移文件以 `300_` 开头。除 HTTP 端口外还监听 daily 宿主端口（只给 orchestrator 内网连，不对外）。会读 orchestrator 的 `tasks`、`task_events`、`task_snapshots` 表（只读），写 access 的 `device_events` 和 `audit`。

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
| `CLOISTER_BOT_HANDOVER_S` | 从别处切走时等原设备交出改动的上限，默认 30 秒 |
| `CLOISTER_PRESENCE_WINDOW_S` | 设备事件流在线判定窗口，默认 60（access 每次 ping 刷新，ping 间隔 `CLOISTER_STREAM_PING_MS` 默认 25 s） |
| `HOST` / `PORT` | 默认 `0.0.0.0:8083` |
| `CLOISTER_DAILY_HOST_PORT` | daily 宿主端口，默认 8084；orchestrator 的 `BOTHOST_DAILY_ADDR` 指向它 |
| `CLOISTER_DAILY_IDLE_S` | 引擎无往来且无待交付 Trigger 这么久后发 `engine.idle`，默认 300 |
| `CLOISTER_SCHEDULE_TICK_MS` | 查到点日程的间隔，默认 1000 |
| `CLOISTER_SCHEDULE_LATE_S` | 晚于原定时间这么久才发出的提醒在文本前注明原定时间，默认 60 |
| `CLOISTER_LOCAL_TASKS` | `online`（默认）：引擎握手时用户有设备在线就声明 `task.local`，这次运行里的任务交给设备、用户确认后在本机跑；`off`：任务一律在云端 runner 里跑 |
| `CLOISTER_LOCAL_TASK_ANSWER_S` | 本机任务确认卡没人回答多久按拒绝处理，默认 300 |
| `CLOISTER_TIMEZONE` | 策略里本地时间窗口（`daily_bot.proactive_push_hours`）用的时区，默认 `Asia/Shanghai` |
| `WECOM_CALLBACK_TOKEN` / `WECOM_CALLBACK_AES_KEY` | 企微自建应用"接收消息"的 Token 与 EncodingAESKey；两个都给了就以自建应用开企微通道，此时还需要 `WECOM_CORP_ID`、`WECOM_AGENT_ID`、`WECOM_SECRET`（可选 `WECOM_API_BASE`） |
| `WECOM_BOT_ID` / `WECOM_BOT_SECRET` | 企微智能机器人的 BotID 与长连接 Secret（机器人 API 配置里连接方式选"使用长连接"）；给了就以智能机器人开企微通道，和上一行二选一，两样都给启动报错。`WECOM_BOT_WS_URL` 默认 `wss://openws.work.weixin.qq.com` |
| `WECOM_BUTTONS` | `off` 时确认类消息一律发编号文本，不发按钮卡片 |
| `WECOM_SEND_MAX_ATTEMPTS` / `WECOM_RETRY_BASE_S` / `WECOM_RETRY_MAX_S` | 发送失败的重试次数上限（默认 8）与退避（默认 2 秒起、封顶 300 秒） |
| `WECOM_BREAKER_THRESHOLD` / `WECOM_BREAKER_OPEN_S` | 连续失败多少次熔断（默认 5）、熔断多久（默认 30 秒） |
| `WECOM_INBOUND_PER_MIN` / `WECOM_GROUP_PER_MIN` | 单个成员单聊、单个群每分钟最多收多少条（默认 30、60），超出的丢弃 |
| `WECOM_HELD_RECHECK_S` | 等推送时段的消息多久再看一次，默认 60 |
| `WECOM_SEND_TIMEOUT_S` | 一条消息停在"发送中"超过这么久，视为发送方中途停了，重新排队（可能重发），默认 120 |
| `WECOM_BOT_NAME` | 应用在群里的名字；群消息里有 `@<名字>` 时 Trigger 标 `addressed: mention` |

## 行为

- 派发：设备先同步 revision，再 `POST /v1/tasks`。带 `lease_token` 时把租约转给任务；不带时要求调用设备当前持有租约，以该设备身份回收给任务（审计里记为 reclaim，原因 `dispatch to <task>`）。revision 不存在返回 409 `revision_conflict`，租约不在手里返回 409 `lease_conflict`。TaskSpec 由本服务补齐（org、dsh 版本、执行器、business_tokens）后交给 orchestrator。
- 租约归还：暂停、结束、取消、启动失败时，orchestrator 用任务的令牌把租约转回派发时持有租约的设备；新令牌经该设备的事件流（`lease.changed`）送达。
- 恢复：租约须在原设备手里（或无人持有），本服务以设备身份回收给任务后调 orchestrator。若设备在任务暂停期间又提交了新 revision，返回 409 `revision_conflict`，租约留在设备。
- 审批、回答：作为一行 JSON（`{"type":"approval",...}` / `{"type":"answer",...}`）写到沙盒里 runner 的 stdin。
- 事件推送：orchestrator 每写一条事件发 `cloister_task_events` 通知；本服务按任务游标（`task_event_push`）把新事件写成 `task.event` 发给该用户所有已批准设备，游标与 `device_events` 同事务推进，启动和断线重连时补推落下的事件。

## 日常 bot

- 实例：每个用户第一次用到时自动有一个云端实例（`bi_cloud_<user>`，默认激活）；设备注册为 standby，同一设备重复注册返回同一实例。
- 切换（架构文档 4.6）：目标是设备时须为已批准且在线；当前激活的是另一台不在线的设备时须带 `force`。bot 工作区租约（`bot:<user>`）随之移动：云端持有时用云端保存的令牌转交，否则以调用设备身份回收（`force` 另记审计 `bot.force_switch`）。从别的设备把 bot 从一台在线设备切走时，先给那台设备的事件流发 `bot.handover`（`bot_handovers` 一行），等它推完改动、引擎退出后回 `POST /v1/bot/instances/{id}/handed_over`，最多等 `CLOISTER_BOT_HANDOVER_S` 秒，超时照样切换；在那台设备自己上切换、或它已离线时不发。未完成回合的 Trigger 放回队列，交给新实例。
- 交付：每个 Trigger 只存一次（id 幂等），按到达顺序成批发出，每个用户同一时刻只有一个未完成回合（跨副本由 Postgres 按用户加锁）。设备激活时发 `bot.turn` 到该设备事件流，设备用 `POST /v1/bot/outbox`（带 `turn_id`）交回结果后关闭回合并发下一批。设备离线时回合照样写进它的事件流（回线后补收），并给用户其他设备发一条离线提示（每次离线只发一次，带切回云端的深链 `alcove://plugin/@precinct/cloister/bot/activate?instance=…&force=1`，由客户端的 cloister 插件处理）。云端激活时交给云端 daily 回合进程（见下节）。
- Outbox：只接受当前激活设备的提交，按消息 id 幂等，发给该用户所有已批准设备（`outbox.message`）。
- 按钮：confirm / reject / later 由宿主直接落账，每条消息只落一次（同一按钮重复返回 204，另一按钮 409），写审计；带 `ticketId` 的消息补发一个同 source 同线程的 Trigger（`meta.action`）。
- 问人一句再回报（`settlement: "report"`）：消息带这个字段时，按钮照常落账，然后把这次点击告诉引擎——`action.settled { messageId, actionId, kind, at }`，引擎不在就向编排器要 runner，引擎没答复就留着（`bot_actions.report`、`acked`），下一个连上来的引擎再收到同一条。它不是 Trigger，不经准入，引擎拿它当"人确实点了"的凭据：成员的 bot 改自己的设置或提示词只能先提议、发这样一张卡片，成员在设备或企微上点了"确认修改"才生效。握手里用 `confirmSources: ["org", "wecom"]` 告诉成员的引擎可以在哪些会话里这样问；总 bot 的握手不给，所以它永远提议不了。只有消息的主人能点（别人是 404）。
- 投递：`POST /v1/deliveries` 用 orchestrator 签的 `biz:inbox.post:<收件人>` 令牌，作为收件人的 `delivery` Trigger 进入队列。
- 在线判定：access 在设备事件流打开期间每次 ping 刷新 `device_presence`；流关闭后不清空，等它过期（多个 access 副本时另一个副本可能还连着）。

## 云端 daily 回合进程

按 Dovetail daily-tools 宿主接口 v1（`bundles/daily-tools/HOST-INTERFACE.md`），本服务是宿主，引擎是客户端。

- 连接：orchestrator 为每个用户起一个 daily 档位沙盒跑 `dsh --profile daily`，cwd 为该用户的 bot 工作区；沙盒没有网络，`DAILY_TOOLS_HOST` 是沙盒里的 unix socket，orchestrator 把每条连接原样转到本服务的 daily 宿主端口。`DAILY_TOOLS_HOST_TOKEN` 由 orchestrator 用服务令牌签（HMAC，含用户与 runner id），任一副本都能校验，不用存状态。每个用户同时只接受一条引擎连接（`-32010`）。宿主声明 `mode: org`、能力 `schedule`，握手时用户有设备在线再加 `task.local`（见下面"本机任务"），并在 hello 结果里带 `trustedSources: ["org", "wecom", "schedule"]`：Trigger 进库前 bot 宿主已做过准入，引擎不再按自己的成员表拦。
- 唤醒：云端激活时，新 Trigger 在入库事务里发 `cloister_bot_wake` 通知。持有该用户引擎连接的副本按顺序 `source.deliver`，引擎应答即视为交付完成；没有副本持有时，由一个副本（`bot_daily_runners.wake_at` 抢占，20 s 内不重复）调 orchestrator 起沙盒，握手后再交付。每 10 s 扫一遍有待交付 Trigger 的云端用户，补漏掉的通知和没连上的沙盒。
- Source 映射：引擎只认 `chat`、`wecom`、`org`、`schedule` 四种来源。`client`、`delivery` 等其他来源交付时改写成 `org`（`threads[].source` 一并改），原来源记在 `meta.cloisterSource` 和 `channel.address.cloisterSource`；引擎在这个 channel 上回复，`channel.send` 和到点的 `notify` 日程据此恢复原来源、去掉该地址键。设备侧 cloister 插件对 org link 做同样的改写（Dovetail `plugins/alcove/cloister`）。
- Outbox：`channel.send` 按消息 id 幂等，发给该用户所有已批准设备，回 `sent`；临时失败回 `-32020`。未发出的消息由引擎在下次握手后重发（宿主接口规定宿主不读引擎 SQLite，这一点替代了 SPEC 原写的"宿主读 SQLite 补发"）。
- 空闲退出：引擎连续 `CLOISTER_DAILY_IDLE_S` 无往来、没有待交付 Trigger 时发 `engine.idle`；引擎回 `quiescent` 后自行退出，沙盒随之删除。回 `quiescent: false` 时按 `retryAfterMs` 再问。连接断开后若还有待交付的，立刻起下一个。
- 会话记录：引擎的 `replica.log.pull {offset, limit}` 由本服务以成员身份读 sync 的 bot 会话日志，`replica.log.push {offset, events}` 带云端持有的 bot 租约写进去（租约冲突时先续一次云端的租约再试）。日志长度不等于 `offset` 或租约不在云端时回 `{ok: false, length?}`，引擎这次运行不再推；sync 暂时失败回 `-32020`。
- 切换：bot 从云端切走之前，引擎还没收到的已发提醒（`bot_schedule_fired` 未确认）先交给引擎，需要时为此拉起沙盒（30 秒为限），然后让引擎 `engine.idle` 推完改动（含主 Session 的会话记录）；切到设备后调 orchestrator 停掉沙盒；切回云端时，设备没答完的回合放回队列，由新起的沙盒处理。

## 本机任务

API 1.3.0，架构文档"云端 bot 发起的本地任务"。引擎握手时用户有已批准设备在线（且 `CLOISTER_LOCAL_TASKS` 不是 `off`），hello 结果带 `task.local`，这次运行里新开的 Ticket 由引擎经 `task.launch` 交给宿主；握手时没有设备在线就不声明，任务照旧在云端 runner 里跑（引擎按 Ticket 第一次开始时的选择一直跑下去）。

- `task.launch`：存 `bot_local_tasks`（`requested`），向用户所有设备推 `local_task`（`op: launch`，带标题、prompt、`expires_at`）。设备弹确认卡，用户选工作区后 `POST /v1/bot/local-tasks/{id}/answer`；第一个回答生效，其余设备收到 `op: settled` 关卡片。宿主等到有回答才回引擎 `{accepted}`（这期间引擎的其它请求照常处理），超过 `CLOISTER_LOCAL_TASK_ANSWER_S` 没人回答按拒绝处理（`expired`），此时设备都不在线则立即回 `{accepted: false}`。同 taskId 重复 launch 返回同一结果。
- `task.input`、`task.stop`：只推给接下任务的设备（`op: input` / `stop`）；还没人回答时 stop 推给所有设备关卡片，等着的 launch 回 `{accepted: false}`。
- worker 事件：接下任务的设备逐条 `POST .../updates`，存 `bot_local_task_updates`（按 `event.id` 幂等），由持有引擎的副本转成 `task.update`，引擎应答后才算送达；引擎不在时拉起 runner 并在握手后重放。`failed`、`ended` 或最终报告让任务进入 `ended`。
- 回答记审计 `bot.local_task_accept` / `bot.local_task_decline`。
- 改派云端（API 1.7.0）：launch 事件带 `ticket_id`。设备可以不在本机跑，而是把这件事作为云端任务派到自己持有的组织工作区（`POST /v1/tasks`，`ticket_id` 取卡上的），再回答 `{accepted: true, workspace_id, cloud_task_id}`。宿主核对任务是本人的、在这个工作区上、为这个 Ticket 派的，且没有替别的卡顶过，然后记在 `bot_local_tasks.cloud_task_id`（迁移 309）。从此云端任务代替本机 worker：它的事件由任务事件推送器（`src/push.ts`）在推给设备的同一个事务里转成 `task.update`（`src/cloudtask.ts`，事件 id 为 `<任务>:<seq>`），回答时先补上关联之前已有的事件；两边都先锁这个任务的推送游标，事件不会落在两者之间。映射：`started` → started；`progress`、`resumed` → progress 报告（引擎不转告人）；`waiting`、`paused` → waiting 报告；`blocked`、`approval_request`、`question` → blocked 报告，后两者带 `question`，提示到客户端的任务卡片上处理；`finished` → 最终 ready 报告；`dropped` → 最终 dropped 报告；`failed` → failed。引擎由此经主会话把进展告诉人（企微或客户端），符合"云端任务的进展、审批与提问经 Router 转达"。设备不能再为它报事件（403）；引擎的 `task.input` 不送达（审批与回答在任务卡片上做）；`task.stop` 直接取消云端任务，租约随之回到设备。

## 日程

- 引擎经 `schedule.sync`（全量替换）、`schedule.set`、`schedule.cancel` 把日程交给宿主，存 `bot_schedules`，带下一次时间 `next_at`。重复规则支持宿主接口规定的 RRULE 子集（`FREQ=DAILY|WEEKLY|MONTHLY`、`INTERVAL`、`BYDAY`（每周）、`UNTIL`、`COUNT`），按日程时区保持当地钟点（跨夏令时不变）；每月 31 号这类规则跳过没有这一天的月份。
- 锁序：日程的写入、到点触发、退出清理都先拿成员锁再碰 `bot_schedules` 的行；到点检查用的是"拿不到就跳过"，所以一个成员的锁被占着时，别人的提醒照常到点。
- 到点：不经模型、不需要引擎在跑。`notify` 直接作为 notice（`purpose: attention`）发给用户所有设备；`trigger` 生成一个 `source: schedule` 的 Trigger（actor 为日程创建者），channel 和首个 thread 取日程 action 带的 channel（提出这个定时任务的会话，宿主接口 v1；没带时为客户端主线程），走正常唤醒。每次发生只触发一次（`bot_schedule_fired` 记 `id@at`，引擎回显日程时从上次处理过的发生次之后算起）；错过多次只补最近一次，并在文本前注明原定时间。多副本靠 `FOR UPDATE SKIP LOCKED` 分摊。
- 回执：触发后通知持有引擎的副本发 `schedule.fired`，引擎不在时下次握手后补发。
- 设备激活时，云端建的日程仍由云端触发并发到所有设备。设备上建的日程只有设备知道，由设备侧 daily 边车触发（cloister 插件在 bot 工作区同步做出来之前总是告诉它 `org.primary: true`），两边不会重复；同步上线后改为持租约的一方触发。

## 企微通道

企微通道有两种接法，下面的队列、顺序、重试、熔断、按钮与编号文本、谁能对话都是同一套（[`src/wecom.ts`](src/wecom.ts)）：

- 自建应用：回调地址是 `<本服务>/v1/wecom/callback`，在企微应用的"接收消息"里配置；企微用 GET 校验 URL，之后用 POST 送消息和事件，都按企微的方式验签、解密；发送走应用的 HTTP 接口。回调地址的域名要是企微认的可信域名（备案主体与企业主体相同或有关联），服务器出口 IP 要在企业可信 IP 里。
- 智能机器人（长连接）：bot 宿主主动连 `wss://openws.work.weixin.qq.com`，用 BotID 与 Secret 订阅，收消息、收按钮点击、发消息都在这条连接上（[`src/aibot.ts`](src/aibot.ts)），不需要回调地址、备案域名和公网 IP。一个机器人同时只能有一条连接，所以多个 bot 宿主副本里只有拿到 Postgres advisory lock 的那个连，它的数据库会话断了就先断开连接；连接断了按退避重连，订阅被拒（BotID 或 Secret 不对）一分钟后再试，被另一处部署接走时等一会儿再接回。文字按 markdown 发；按钮点击要在 5 秒内答复，宿主落账后立即把卡片换成所选项；语音消息按企微给的转写文字处理。还没对真实企微验证的：卡片在长连接下是否可用（不可用时照常退化成编号文本）、主动推送的条件（文档说成员要先给机器人发过消息）、各错误码；断线期间成员发的消息企微不会补发。回调里的 userid 只有机器人由企业超级管理员创建时才是明文，否则是加密 id、对不上成员。

- 单聊：已加入组织的成员发的文字消息成为 `wecom` Trigger，主线程是他在客户端的 `main`，回复通道是企微；同一个 `MsgId` 只算一次。没加入组织、策略关了企微对话（`channels.enabled` 不含 `wecom` 或 `daily_bot.wecom_conversation: false`）、不是文字，各回一句固定的话，不唤醒引擎。每人每分钟超过上限的消息丢弃，提示一次。
- 发送：`channel.source` 是 `wecom` 的消息发到企微，收件人只能是这个 bot 的主人本人（地址里写了别人的不发，成员之间走投递）；`client` 通道上目的为 attention 的消息也推到企微，result 只在本人没有设备在线时推。推送看策略 `channels.proactive_push` 和 `daily_bot.proactive_push_hours`（发送时判断，时段外的先等，不挡后面的回复）。消息在入 Outbox 的事务里进 `bot_wecom_out`，按成员顺序发：取出时连同"按钮和数字的含义"一起标记为发送中并提交，然后在不持有任何锁的情况下调企微接口，最后再写结果；同一个人排在后面的消息会等前一条发完。失败退避重试，企微不认识收件人就丢弃，连续失败到阈值后暂停一会儿。
- 按钮：confirm / reject / later 发成按钮卡片，点了由宿主落账（审计里注明 via wecom）、把卡片换成所选项，本人各设备收到 `outbox.settled`；卡片发不出去时改发编号文本，回数字落账（选项超过九个时编号是两位数；这条回复答的是哪条消息按 `MsgId` 记下，企微重发同一个回调不会落到别的消息上；在 Alcove 里处理过的消息也不再算"还开着的那一问"）。卡片里的深链以链接行写在正文，和纯文本一样。按钮和数字的含义在消息发出之前就已落库，所以成员在企微接口应答回来之前点的按钮不会丢；消息最终没发出去时这条记录会撤掉。已经落过账的再点，卡片显示"这条已经处理过了"。
- 切回云端：主力设备离线的提示在企微上带"切回云端"按钮，点了强制把 bot 切回云端实例，排队的消息随即交给云端。

## 总 bot

伪用户 `org:bot`，只有云端实例。带 `ChatId` 的企微回调是群消息：发送者是已加入的成员、这个群没超过每分钟上限时，成为总 bot 的 `wecom-group` Trigger（没有回复通道）。总 bot 的引擎握手得到 `acceptMode: "observe"`、空的 `trustedSources`、`observedSources: ["org"]`（群里的人引擎不认识也不该信，但要评估：不点名的话引擎会在看内容之前就全部忽略）、能力 `decisions`，用 `decision.recorded {decision: {id, triggerId, kind, wouldAccept?, reason?, at}}` 上报决策，存 `org_bot_decisions`；控制台看 `GET /v1/admin/org-bot/decisions`（在 access 上）。它什么都做不了：`channel.send` 回 `dropped`，日程和本机任务回 `-32021`，用它的 business token 派任务或投递是 403。成员的 bot 不上报决策。成员 bot 的握手也带 `acceptMode`，取自策略 `daily_bot.accept_mode`。

## watchdog 通知与退出组织

- `POST /internal/v1/bot/watchdog`（服务令牌）：watchdog 暂停了某成员的云端任务后调用。给该成员路由一条 `watchdog` Trigger（`meta` 里有 task_id、ticket_id、rule、detail、snapshot_id、`notified: true`），并直接发一条带 `alcove://task/<id>` 链接的通知；按任务和运行次数幂等。只带 `ticket_id` 和 `spell`（不带 `task_id`）时是成员 bot 的某件事没有进展：Trigger 说明没有停下工作，通知不带链接和按钮；按 Ticket 和那段安静期幂等。
- 成员退出或被移除后，access 留下 `leave_jobs`，本服务的 leave worker（[`src/leave.ts`](src/leave.ts)）执行：断开引擎、停 daily 回合进程、取消未结束的云端任务；断开只是第一道，真正的围栏在库里——引擎的写入（日程、本机任务）在成员锁内核对 `left_at`，所以已经读进来、排在队列里的请求，以及别的副本上那条连接，都写不回已经清掉的数据；策略为 `export_then_destroy` 时把 bot 记录和编排器上的 bot 工作区存进 `leave_exports`；然后删除该成员在本服务各表里的记录、设备事件日志里发给他各设备的副本（只留撤销与 `wipe`）、sync 里的 bot 工作区变更流与会话日志（`DELETE /v1/sync/bot`；导出时会话日志放在 `bot_conversation`，每条事件是它的 JSON 文本：日志里可能有 NUL，而导出存在 jsonb 里）和编排器上的 bot 工作区（`DELETE /internal/v1/daily/{user}?purge=1`）。已退出的成员不再接收任何 Trigger。

## 测试

`sudo -E node e2e/c3.ts`（仓库根目录，需要 containerd、Go 与 Postgres），报告写到 `e2e/report/c3.md`。日常 bot：`node e2e/bot.ts`（只要 Postgres），报告写到 `e2e/report/bot.md`。云端 daily 回合进程：`sudo -E node e2e/daily.ts`（同 C3，引擎为 `e2e/sandbox/daily-engine.js` 替身），报告写到 `e2e/report/daily.md`。本机任务与改派云端：`node e2e/local-tasks.ts`（只要 Postgres，引擎替身直连 daily 宿主端口，编排器是替身），报告写到 `e2e/report/local-tasks.md`。重复规则单测：`node --test services/bothost/test/rrule.test.ts`。企微通道：`node e2e/wecom.ts`（`CLOISTER_E2E_WECOM=aibot` 时同一场景走智能机器人长连接，报告 `wecom-aibot.md`）；C4 全链（宿主侧）：`node e2e/c4.ts`；总 bot：`node e2e/c6.ts`；退出组织：`node e2e/c8.ts`（都只要 Postgres，引擎和编排器是替身，报告在 `e2e/report/` 下同名 `.md`）。

## 项目 Source（SPEC 3.7）

项目服务命令、Sync 游标和端云引擎接口见 [API 契约](../../contracts/v1/api.md#m7-项目-source内部)。

用独立 PostgreSQL Unix socket 跑集成场景。脚本建立并清理独立命名的测试库，覆盖两个 HTTP 服务、设备事件持久化、DailyHost TCP 连接和编排器 HTTP 边界，后两端用测试对端按协议重放。

```sh
DATABASE_URL='postgresql://m7test@localhost/postgres?host=%2Ftmp%2Fyour-isolated-pg' \
  CLOISTER_E2E_REPORT=/tmp/bothost-m7-report.json node services/bothost/e2e/project.ts
```
