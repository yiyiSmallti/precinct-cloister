# Cloister API v1

版本 1.16.0 · 2026-12-18（1.1.0 增加企微回调与控制台端点；1.1.1 补记 `offset_conflict` 错误码与租约权限；1.2.0 增加组织工作区登记与本机执行用的 gateway_token；1.3.0 增加云端 bot 发起的本机任务 `local_task`；1.4.0 增加企微消息回调、设备事件 `outbox.settled`、任务事件的 `tool` 字段、退出组织的云端数据处理，以及控制台的健康、总 bot 决策、移除成员与导出端点；1.5.0 增加设备上日常 bot 引擎用的 gateway_token；1.6.0 增加设备事件 `bot.handover` 与 `handed_over` 应答：在别处切走 bot 前先让运行它的设备交出改动，以及 bot 的会话日志 `/v1/sync/bot/log`：主会话的记录跟着主力走；1.7.0 本机任务可改派云端：`local_task` 的 launch 带 `ticket_id`，`local_task_answer` 带 `cloud_task_id`；1.8.0 增加邀请码：没有企微扫码登录的组织由管理员发单次有效的邀请码，`join_request` 可以带 `invite_code` 代替 `code`；1.9.0 ADR 0008 三层执行：待确认状态与开工/退回（`POST /v1/projects/{p}/issues/{id}/{start|return}`）、`GET …/issues/{id}/branch`（成员自己推送）、`POST …/issues/{id}/file-delivery`（设备文件交付）、`POST /v1/tasks` 接受 `issue_id`、`project_task_launch` 接受 `executor`/`worktree`（云端只认 `cloud-sandbox`，其余拒绝而非 400）、知识修订 `POST /v1/sync/knowledge/revisions` 与看板评审 `GET|POST /v1/org/knowledge/revisions…`、目录权限 `PUT /v1/admin/users/{id}/permissions`、总 bot 能力 project.read/knowledge.write/notify 与 issue.propose（`/internal/v1/project/propose`）、bot 实例首次注册按 `daily_bot.default_primary`（默认 device）自动成为主力；1.10.0 ADR 0013 会话仓库：`/v1/sessions…`（清单、按事件条数追加的事件段与 `segment_id` 幂等、写入方锁定、按权限读与审计、保留清理、可选服务端 NER）、`GET /v1/sessions/config` 组织会话脱敏密钥、策略 `rules.sessions`、目录权限 `sessions.read`；`/v1/health` 的 `version` 报 API 版本；1.11.0 ADR 0013 S4 会话作为知识来源：`knowledge.write` / `POST /v1/sync/knowledge/revisions` 可带 `sources`（会话与条目范围，摘录由 sync 从会话存的文本复制）、修订详情带 `sources`（无会话权限的评审人只见摘录）、看板「提为知识」`POST /v1/org/knowledge/suggestions`、项目命令 `issue.completed`（只给总 bot，带这个 Issue 下各会话的摘要）、会话清单的 `summary_seq`；1.12.0 Charter ADR 0012 B7 成员声明：`POST /v1/access/member-claim`，策略快照带 `member_claim_keys`；1.13.0 会话状态增加 `idle`：回合之间等下一轮输入、没有结束（ADR 0013 会话清单）；1.14.0 邀请码的应答带 `join_link`：在装了 Alcove 的电脑上一点就加入的链接；1.15.0 成员多设备与 Gitea：`POST /v1/access/device-enrollments` 已批准的设备为同一成员的另一台 Alcove 开登记码，`join_request` 可以带 `enrollment_code`（连同 `mesh`）加入并直接批准；`POST /v1/access/forge-credential` 给设备发成员的 Gitea 令牌；邀请加入后自动开 Gitea 账号；1.16.0 成员绑定自己已有的 Gitea 账号：`POST /v1/access/forge-binding` 走 Gitea OAuth 并在浏览器里确认，之后给设备的是短期 OAuth 令牌；Gitea 已有同名账号时不再另开带后缀的账号，`forge-credential` 回 409 `forge_binding_required` 让成员选择绑定或 `POST /v1/access/forge-account` 另开；早先加入或不凭邀请加入、没有开户任务的成员取凭据得到 `unbound`，由成员绑定或另开；Gitea 站点策略禁止账号写入时回 403 `forge_write_denied`；连廊不再重设任何成员的 Gitea 密码；设备事件 `forge.updated`）· 正文 schema 见同目录 `*.schema.json`，下表 "正文" 一列写 schema 文件或 `api#/$defs/<名>`（即 `api.schema.json` 的 `$defs`）。

## 通用约定

- 基础路径 `/v1`；JSON 正文 `Content-Type: application/json`，字段 snake_case。例外：`Trigger` 与 `OutboxMessage` 沿用 dsh-superagent 引擎的字段名（如 `ticketId`），因为 bot 宿主把它们原样交给 `daily-tools`。
- 鉴权：`Authorization: Bearer <token>`。下表 "令牌" 一列：`org` = org_token（Alcove `cloister` 插件）；`biz:<scope>` = business_token（`org-tools`、云沙盒包装器）；`gw` = 服务间令牌（`gatehouse-cloister` 插件，部署时配置）；`none` = 无需令牌。
- 错误：非 2xx 一律返回 `api#/$defs/error`。约定的错误码：`unauthorized`(401)、`revoked`(401，带 `wipe: true`；access 另带 `device_state`：`rejected` 是待审批时被管理员拒绝，`revoked` 是批准后被撤销或成员已退出，错误码不变以兼容旧客户端)、`device_pending`(403)、`forbidden`(403)、`not_found`(404)、`lease_conflict`(409，带 `current`)、`revision_conflict`(409，带 `current`)、`offset_conflict`(409，流追加 offset 不等于当前长度，`current` 为 `{workspace_id, stream, length}`；会话事件见「会话仓库」)、`invalid_state`(409)、`mesh_binding_conflict`(409，1.12.0 成员声明)、`invalid_request`(400)。
- 幂等：带 id 的写入（审计记录 id、`client_msg_id`、OutboxMessage id）重复提交只生效一次。
- 兼容规则见[契约约定](../README.md#约定)。邀请码创建请求及部分项目控制消息会拒绝未知字段。

## 接入（services/access）

| 方法 | 路径 | 令牌 | 正文 | 响应 |
| --- | --- | --- | --- | --- |
| GET | `/v1/access/wecom/authorize?redirect_uri=&state=&mode=web\|qr` | none | — | 302 到企微授权页（`qr` 为外部浏览器扫码，默认；`web` 为企微内网页授权）。`redirect_uri` 只能是本机回环地址或 `alcove://`。组织没配企微自建应用时 404（改用邀请码，1.8.0） |
| GET | `/v1/access/wecom/callback?code=&state=` | none | — | 企微回跳到这里（应用可信域名），再 302 到客户端的 `redirect_uri?code=&state=`（state 为客户端自己的） |
| GET | `/v1/access/web/login?return=&nonce=` | none | — | 网页看板登录：由看板的 `/v1/project/web/login` 跳来，`nonce` 是看板放在自己 Cookie 里的随机数的 SHA-256（缺少时 400）；302 到企微授权页（企微内为网页授权，其余扫码）。`return` 只能是 `/board` 下的页面，否则回到 `/board/`。没配企微或 `CLOISTER_WEB_BOARD_URL` 时 404 |
| GET | `/v1/access/web/callback?code=&state=` | none | — | 已加入且有已获批设备的成员：302 到 `<看板>/v1/project/web/session?ticket=`（一次性，60 秒，只能在带着同一个 nonce Cookie 的浏览器里兑换）；其他人 302 到 `<看板>/board/?login_error=not_member`，审计 `web.signin` denied |
| POST | `/v1/access/join` | none | `api#/$defs/join_request` | `api#/$defs/token_grant`。凭据三选一：企微回跳给的 `code`，或管理员发的 `invite_code`（1.8.0，单次有效，大小写、空格、连字符不计），或成员已批准的设备开的 `enrollment_code`（1.15.0，必须同时带 `mesh: {device_id, public_key}`，且与开码时绑定的 mesh 身份一致）。邀请码不对、已用、已撤销或已过期一律 401 `unauthorized`，提示相同；加入被拒（设备数上限 403、上一次退出还没清完 409）时邀请码不算用过。设备审批照常按策略，登记码加入的除外：新设备直接 `approved`，`decided_by` 记 `device:<开码设备>`，审计注明担保设备和登记码；登记码不对、已用、过期、mesh 身份不符、开码设备已不是 approved 或成员已退出一律 401 `unauthorized`；`max_devices_per_user` 照常算（403，码不算用过）；这台 Alcove 已绑在组织另一台在用的设备上 409 `mesh_binding_conflict`。其它两种方式也可以带 `mesh`，目前不使用。1.15.0 起配了 Gitea 自动开户（`GITEA_ADMIN_TOKEN` 与 `CLOISTER_WECOM_AUTO_PROVISION=true`）时，邀请加入成功后连廊为没有 Gitea 账号的成员开一个；开户在加入提交之后做，Gitea 出错不影响加入，之后重试。设备进入待审批时，连廊给每位组织管理员（`org_admin`、`org_owner`）发一条企微消息，附看板设备页的链接（配了 `CLOISTER_WEB_BOARD_URL` 时）；经 bothost 的企微通道发送，没有企微通道或管理员没有企微账号时不发，记日志，加入不受影响 |
| POST | `/v1/access/refresh` | none | `api#/$defs/refresh_request` | `api#/$defs/token_grant`；待审批 403 `device_pending`；已拒绝或已撤销 401 `revoked` + `wipe`，`device_state` 区分两者 |
| POST | `/v1/access/leave` | org | — | 204；成员退出组织：本人全部设备撤销并各收到 `device.state`（revoked）与 `wipe`，之后任何带旧令牌的调用都是 401 `revoked` + `wipe`；工作区密钥停止下发，gateway_token 失效；云端 bot 数据按策略 `memory.on_leave` 导出后销毁或直接销毁 |
| POST | `/v1/access/export` | none | `api#/$defs/refresh_request` | 已退出的成员取回自己的导出：`{ org_user_id, created_at, has_workspace, export }`（`export.bot` 含 triggers、outbox、actions、schedules、local_tasks，另有 `bot_workspace_changes`）。凭据是**随这次退出被撤销的设备**手里最后一个（未用过的）refresh_token；别的设备、还在组织里的成员、没有导出，一律 404；令牌不认识或已用过 401 |
| POST | `/v1/access/export/workspace` | none | `api#/$defs/refresh_request` | 同上，返回编排器上 bot 工作区（引擎 SQLite 与 dsh home）的 gzip tar；导出里没有则 404 |
| GET | `/v1/access/devices/self` | org | — | `api#/$defs/device` |
| GET | `/v1/access/policy` | org | — | `policy.schema.json`（PolicySnapshot）；支持 `If-None-Match` → 304：回传上次响应的 `ETag` 原值（1.12.0 起 ETag 不透明，除策略版本外还随成员声明公钥变化；只带 `"<policy_version>"` 的旧客户端总拿到完整策略） |
| GET | `/v1/access/stream` | org | — | SSE，每条 `api#/$defs/server_event`；支持 `Last-Event-ID` |
| POST | `/v1/access/gateway-token` | org | `api#/$defs/gateway_token_request` | `api#/$defs/gateway_token_grant`；工作区未登记 404；策略关了本机执行或本机组织工作区 403 `forbidden`（`executors.local.enabled` 与 `workspaces.local_org_workspace.enabled` 任一为 false 都拦；后者不拦下一行的 bot 令牌，判断本机能不能跑组织工作区要两个都看） |
| POST | `/v1/access/bot-gateway-token` | org | — | `api#/$defs/bot_gateway_token_grant`（1.5.0）：成员在这台设备上的日常 bot 引擎用（组织成员的 bot 工作区归组织，模型调用同样经组织网关）；不带工作区，分级固定 internal，解析出的网关上下文没有 `workspace_id`；策略关了本机执行（`executors.local.enabled: false`）403 `forbidden` |
| POST | `/v1/access/member-claim` | org | `api#/$defs/member_claim_request` | `api#/$defs/member_claim_grant`（1.12.0）：这台设备在组织里的成员声明，Alcove 在多设备连接里出示，证明它是哪个组织、哪个成员的设备（Charter ADR 0012 第 8 节）。内容见 `api#/$defs/member_claim_payload`，用签 org_token 的组织密钥签，公钥在策略快照的 `member_claim_keys`；有效期缺省 12 小时（`CLOISTER_MEMBER_CLAIM_TTL_S`）。第一次请求把设备和这个 mesh 身份绑定，之后报别的 mesh 身份 409 `mesh_binding_conflict`；这个 mesh 设备 id 已绑在另一台在用的设备上也是 409 `mesh_binding_conflict`；待审批 403 `device_pending` |
| POST | `/v1/access/device-enrollments` | org | `api#/$defs/device_enrollment_request` | 201 `api#/$defs/device_enrollment`（1.15.0）：已批准的设备为同一成员的另一台 Alcove 担保，得到 `{ enrollment_code, expires_at }`。码单次有效、10 分钟过期，绑定这位成员和请求里的 mesh 身份（`mesh_device_id`、`mesh_public_key`），只在这次应答里出现，库里只存哈希；审计 `device.enrollment_create`。这台 Alcove 已是组织在用的设备 409 `mesh_binding_conflict`；待审批 403 `device_pending` |
| POST | `/v1/access/forge-credential` | org | 无 | `api#/$defs/forge_credential`（1.15.0）：`{ base_url, login, token, kind, expires_at? }`。连廊开的账号（`kind: provisioned`）：按设备签发的 Gitea 访问令牌（作用域 `write:repository`、`read:user`），名为 `alcove-<device_id>`；再请求一次换新的，旧的作废；设备撤销或成员退出后连廊删掉它。库里只记令牌名，不存令牌；这类账号的随机密码用 `CLOISTER_KEK` 加密保存（Gitea 只允许以用户身份的 basic auth 创建令牌）。成员绑定的已有账号（1.16.0，`kind: oauth`）：用连廊保存的 OAuth 刷新令牌换一个短期 OAuth 访问令牌（`expires_at` 前再取），不保存成员密码；成员退出时删掉刷新令牌。邀请加入的成员加入后由连廊开户（`CLOISTER_WECOM_AUTO_PROVISION=true`），还没开好时取凭据当场再试一次；早先加入、没有开户任务的成员得到 `unbound`，由成员选择绑定已有账号或要连廊开一个。连廊没配 Gitea 404 `not_found`；账号还在开 409 `forge_not_ready`（稍后重试）；要成员绑定 409 `forge_binding_required`，带 `reason`（`name_taken` Gitea 已有同名账号、`unbound`、`expired`、`password_changed`、`no_secret`）、`can_bind`、`can_create`，连廊绝不重设成员密码；Gitea 的站点策略不许这个账号写入（例如定制 Gitea 的人工写入名单 `XJR_HUMAN_WRITE_UIDS`，回 403 `Site policy: read-only identity`）时 403 `forge_write_denied`（1.16.0），消息写明账号和 uid，要站点管理员放行，客户端再问也没用；Gitea 出错 502 `forge_unavailable`；待审批 403 `device_pending`；审计 `forge.credential` |
| POST | `/v1/access/forge-binding` | org | 无 | 201 `api#/$defs/forge_binding`（1.16.0）：`{ url, expires_at }`，成员绑定自己已有的 Gitea 账号。设备在浏览器打开 `url`（Gitea 的 OAuth 授权页，用看板登录的 OAuth 应用，回调先到看板的 `/v1/project/web/gitea/callback`，再按 `gfb_` 开头的 state 转到 `GET /v1/access/forge/callback`），10 分钟内有效。连廊拒绝站点管理员、未激活或已绑给别的成员的账号，然后在浏览器里写明账号和连廊成员、请本人确认（`POST /v1/access/forge/confirm`），确认后才建映射、保存加密的刷新令牌，原来映射的连廊开的账号先删掉它的设备令牌；成员各已批准设备收到 `forge.updated`。审计 `forge.bind_start`、`forge.bind`。没配 OAuth 应用 404 `not_found`；待审批 403 `device_pending` |
| POST | `/v1/access/forge-account` | org | 无 | 204（1.16.0）：成员没有自己的 Gitea 账号，但 Gitea 已有同名的（`forge_binding_required` 的 `name_taken`）：连廊另开一个带后缀的账号。已有映射 409 `conflict`；连廊不开户 403 `forbidden`；审计 `forge.account_request` |

## 同步（services/sync）

`{ws}` 为组织工作区 id，先经 `PUT /v1/sync/workspaces/{ws}` 登记（名称与数据分级）。组织工作区的 blob 按明文同步：云沙盒任务要读工作区（架构 4.5）；组织密钥加密的是设备上的落盘副本（架构 4.4），由 cloister 插件负责。sha256 按存储字节计算；`key_version` 留给以后的客户端加密。

| 方法 | 路径 | 令牌 | 正文 | 响应 |
| --- | --- | --- | --- | --- |
| GET | `/v1/sync/workspaces` | org | — | `api#/$defs/org_workspace` 数组 |
| PUT | `/v1/sync/workspaces/{ws}` | org | `api#/$defs/workspace_meta` | `api#/$defs/org_workspace`（新登记 201）；把 data_class 调低 403 `forbidden` |
| POST | `/v1/sync/blobs/missing` | org | `api#/$defs/blobs_missing_request` | `api#/$defs/blobs_missing_response` |
| PUT | `/v1/sync/blobs/{sha256}` | org | 原始字节（`application/octet-stream`） | `sync-object#/$defs/blob`；摘要不符 400 |
| GET | `/v1/sync/blobs/{sha256}` | org | — | 原始字节 |
| POST | `/v1/sync/workspaces/{ws}/revisions` | org | `api#/$defs/revision_commit` | 201 `sync-object#/$defs/revision`；`parent` 不是最新 409 `revision_conflict`；租约不符 409 `lease_conflict` |
| GET | `/v1/sync/workspaces/{ws}/revisions/{n\|latest}` | org | — | `sync-object#/$defs/revision` |
| POST | `/v1/sync/workspaces/{ws}/streams/{stream}?offset=&lease_token=` | org | 原始字节（JSONL，≤ 4 MiB） | `sync-object#/$defs/segment`；`offset` 不等于当前长度 409 |
| GET | `/v1/sync/workspaces/{ws}/streams/{stream}` | org | — | `api#/$defs/stream_info` |
| GET | `/v1/sync/workspaces/{ws}/streams/{stream}/data?offset=` | org | — | 从 offset 起的原始字节 |
| POST | `/v1/sync/bot/changes` | org | `api#/$defs/bot_changes_push` | `api#/$defs/bot_changes_page`（含服务端分配的 seq 与冲突） |
| GET | `/v1/sync/bot/changes?after=<seq>&limit=` | org | — | `api#/$defs/bot_changes_page` |
| POST | `/v1/sync/bot/log` | org | `api#/$defs/bot_log_push` | `api#/$defs/bot_log_length`（1.6.0）；不持有 bot 租约 409 `lease_conflict`；`offset` 不等于日志现在的长度 409 `offset_conflict`，`current` 为 `{length}`；`events[i].seq` 不等于 `offset + i` 400 |
| GET | `/v1/sync/bot/log?offset=&limit=` | org | — | `api#/$defs/bot_log_page`（1.6.0）；`limit` 默认 200、至多 1000，一页另按大小截在约 1 MiB |
| POST | `/v1/sync/knowledge/revisions` | org | `{target, content, reason}`（content 为完整新内容） | 201 `{id, state:"pending"}`（1.9.0 ADR 0008 决定 1/5）：组织知识 `org:knowledge` 的待评审修订；覆盖式，批准即整体替换目标；记录提交时目标版本，评审卡片提示「内容已在提交后变化」；1.11.0 起可带 `sources: [{session, from_seq, to_seq, suggestion?}]`（至多 20 段，每段不超过 2000 条）：总 bot 自己引用的范围必须含它读得到的摘要或报告（`summary_seq`），摘录取这段里的压缩摘要与报告；带 `suggestion` 的取成员「提为知识」时的摘录。范围越界、会话已清理、总 bot 读不到（`visibility: self`）一律 400/403，不写修订。审计 `knowledge.propose` 的 `reason` 列出来源 |
| GET | `/v1/org/knowledge/revisions?state=` | member（`knowledge.review` 权限） | — | 待/已评审修订数组（1.9.0） |
| GET | `/v1/org/knowledge/revisions/{id}` | member（`knowledge.review`） | — | 修订详情含新旧内容（1.9.0）；1.11.0 起带 `sources: [{ord, from_seq, to_seq, excerpt, from: summary\|suggestion, can_open, session_id?, session_title?}]`：`excerpt` 人人可见，`session_id` 只给能完整读这个会话的人（`can_open: true`），其余只见摘录 |
| POST | `/v1/org/knowledge/suggestions` | member（看板会话） | `{id, session_id, from_seq, to_seq, target, note?}` | 202 `{suggestion, trigger_id}`（1.11.0「提为知识」）：成员须能完整读这个会话（否则 403，记审计 `session.read` denied）；sync 从会话存的检索文本取这段摘录记为提议（`knowledge_suggestions`，按 `id` 幂等），bothost 把它作为 Trigger（`meta.kind: knowledge.suggested`）交给总 bot 起草修订。提议本身不是知识 |
| POST | `/v1/org/knowledge/revisions/{id}/approve\|reject` | member（`knowledge.review`） | `{reason?}` | 批准覆盖目标 / 驳回，记审计（1.9.0） |

`{stream}` 需 URL 编码（如 `sessions%2F<session_id>.jsonl`）。

bot 的会话日志（1.6.0）：成员 bot 主会话（dsh Session）的事件，每个成员一份，跟变更流一样随主力在云端与设备之间走（Dovetail daily-tools 宿主接口 4.3 `replica.log.*`）。只有持有 `bot:<org_user_id>` 租约的一方能写，只能接在末尾；事件按原文存、原文返回，服务端只核对 `seq` 连续。写入方的 `offset` 与日志长度不符说明 bot 在别处跑过，以日志为准，写入方下次启动时拉。成员退出组织时与变更流一起删掉（`DELETE /v1/sync/bot`）。

## 会话仓库（services/sync，1.10.0）

组织工作区里的会话（ADR 0013）：设备上的 cloister 插件上传清单与事件，看板与总 bot 按权限读。令牌一列：`org` 写入时必须是设备的 org_token（服务令牌、管理员令牌写一律 403）；读取时成员身份取自 org_token；`admin` = 管理员令牌（与 access 的 `CLOISTER_ADMIN_TOKEN` 同值，sync 上配置了才有）。连廊没有配置会话仓库（见下文「部署」）时，下列接口一律 404，客户端按「还不支持」处理：会话暂存本机，每天再探测。支持与否也可看 `GET /v1/health` 的 `version >= 1.10.0`。

| 方法 | 路径 | 令牌 | 正文 | 响应 |
| --- | --- | --- | --- | --- |
| GET | `/v1/sessions/config` | org（设备） | — | `api#/$defs/sessions_config`：组织级会话脱敏密钥（32 字节，base64）与 `key_id`。同一组织恒定，各设备拿到的相同 |
| PUT | `/v1/sessions/{id}` | org（设备） | `api#/$defs/session_manifest` | 新建 201 / 更新 200，`api#/$defs/session`。第一次写入的（成员，设备）成为写入方，之后别的设备或成员写这个会话（清单、事件、结束）一律 403 `forbidden`，并审计 `session.write`（`result: denied`） |
| POST | `/v1/sessions/{id}/events?offset=&segment_id=` | org（设备） | JSONL（`application/x-ndjson`，1 字节到 4 MiB），每行一个 `api#/$defs/session_event` | 200 `api#/$defs/session_append`；见下文「追加协议」 |
| PUT | `/v1/sessions/{id}/end` | org（设备） | `api#/$defs/session_end` | 200 `api#/$defs/session`；`ended_at` 早于 `started_at` 400；`status` 为 `idle`（没有结束）400；不存在 404 |
| GET | `/v1/sessions?project=&issue=&member=&workspace=&kind=&executor=&status=&model=&has_pr=&q=&since=&until=&limit=` | org 或 admin | — | `api#/$defs/session_list`：调用者能看的会话，按 `started_at` 倒序，`limit` 默认 100、至多 500。`project` 比较会话归属的项目（`scope_project`：清单的项目、Issue 所在项目或项目代码工作区）；`has_pr` 为 `1`/`0` 只要有/没有 PR 的；`since`/`until` 比较 `started_at`（含 since、不含 until）；`q` 是子串检索（标题、摘要、成员名、消息、工具名与参数、报告），不足三个字（如两个字的中文人名）也能搜到 |
| GET | `/v1/sessions/{id}` | org 或 admin | — | `api#/$defs/session`；无权 403 `forbidden`，不存在 404 |
| GET | `/v1/sessions/{id}/events?offset=&limit=` | org 或 admin | — | `api#/$defs/session_events_page`：`seq > offset` 的事件（`offset` 缺省 0），`limit` 默认 200、至多 1000，一页另按大小截在约 1 MiB（至少一条）。事件按存下的原文返回。总 bot 与无权者 403 |
| DELETE | `/v1/sessions/{id}` | admin | — | 200 `api#/$defs/session`（存根）：删事件、附件与检索文本，留清单与审计 `session.delete` |

**会话状态**（`api#/$defs/session_status`）：`running` 一个回合正在进行；`idle`（1.13.0）回合之间、等下一轮输入，会话没有结束；`done`、`failed`、`cancelled`、`abandoned` 已结束（`PUT …/end` 写入）。清单每次上传带当前状态，已结束的会话不再被清单改回。1.13.0 之前的客户端只发 `running`，回合之间也是 `running`；连廊比 1.13.0 旧时清单里的 `idle` 回 400，插件改发 `running` 重传。

**追加协议（冻结）**：

- **长度与 offset 按事件条数计**，不是字节。会话的 `length` 是已存事件的条数，也就是最后一条的 `seq`；事件的 `seq` 从 1 起、连续。`offset` 是写入方认为连廊上现有的条数，正文第一行的 `seq` 必须是 `offset + 1`，之后逐行加一。任何一行不是 JSON 对象、没有 `type`，或 `seq` 不是它的位置：400 `invalid_request`，什么都不写。
- **`segment_id` 必填**，格式 `<会话 id>:<首 seq>-<末 seq>:<sha256>`：会话 id 即路径里的 `{id}`；首、末 seq 是这段正文第一行与最后一行的 `seq`（十进制整数）；sha256 是客户端这段正文（本机脱敏后、发送的字节）的小写十六进制摘要，服务端不重算比对。会话 id 或起止 seq 与正文不符：400。
- **判定顺序**：写入方核对（403）→ `segment_id` 已存在于这个会话：200 `{length, duplicate: true}`（`length` 为当前条数，不再写一遍；不看 offset）→ 会话已清理（保留期或管理员删除）：409 `invalid_state` → `offset != length`：409 `offset_conflict` → 写入。会话清单还没 `PUT` 过：400。会话正文超过 200 MiB：413。
- **409 `offset_conflict` 回包**：`current` 为 `api#/$defs/session_offset_conflict`，即 `{length, segments: [{segment_id, offset, first_seq, last_seq}]}`，`segments` 是 `offset >= 请求的 offset` 的各段，按写入顺序。每段的 `offset` 是写入它之前的条数，`first_seq = offset + 1`。插件据此比对自己的待确认段（`segment_id` 一致即视为已成功），或在待确认段丢失时按 `seq` 首尾相接认下。
- **成功 200**：`{length, segment: {segment_id, offset, first_seq, last_seq, sha256, request_sha256}}`。`request_sha256` 是收到的正文的摘要；`sha256` 是存下的字节的摘要，服务端 NER 打过码时两者不同。
- **服务端 NER**：策略 `sessions.ner` 为 `auto` 且连廊配置了检测器时，落盘前对每条事件除 `seq`、`type`、`at`、`role`、`tool`、`kind`、`status`、`outcome`、`answeredIn`、`device`、`sha256`、`blob`、`isError`、`truncated`、`omitted`、`ref`、`agent` 以外的文本调 Gatehouse 的 `gatehouse.plugin.v1.Detector/Detect`（偏移按 Unicode 码点），`sessions.redaction` 里该类为 `mask`（未列出即 `mask`）时替换成 `{{KIND_xxxxxxxx}}`：`xxxxxxxx` 是 base32（字母表 `abcdefghijklmnopqrstuvwxyz234567`，无填充）编码的 HMAC-SHA256(组织会话脱敏密钥, KIND + "\0" + 原文) 的前 8 位，与 Gatehouse 和设备上的记号一致。被改的行重新序列化，没改的行原样保存。NER 关闭、没配检测器或检测器出错时这段原样落盘，会话的 `ner_state` 变为 `skipped`（之后不再回到 `done`）；每段都经过 NER 时为 `done`。
- **PR**：事件里最后一个 `artifact` 且 `kind` 为 `pr`、`url` 为 http(s) 的，记为会话的 `pr`（`{url, branch?, state?}`），列表与单个会话都带，清理成存根后保留。
- **检索与摘要**：`message` 的 `text`、`tool` 的工具名与参数、`report`、`compaction` 的 `text` 按（会话，seq）记入检索文本；会话的 `summary` 取最后一份 `compaction` 或 `report`。事件顶层的 `blob`（或 `sha256`）若是 sha256，记为这个会话的附件（字节经 `/v1/sync/blobs` 上传）。

**看板（services/project，S3）**：网页看板经 `GET /v1/org/sessions?…`（参数同上，另有 `mine=1` 只列自己的）、`GET /v1/org/sessions/{id}`、`GET /v1/org/sessions/{id}/events?offset=&limit=` 读会话，用看板的登录会话；project 以服务令牌代成员（`X-Cloister-On-Behalf-Of`）转给上面的接口，权限与审计都由 sync 照下文判定，project 只补项目名与 Issue 标题（`projects`、`issues` 两张对照表）。

**谁能读（ADR 0013 第 7 节）**：本人读自己的全部会话；策略 `sessions.visibility` 为 `project`（缺省）时，项目成员读挂在本项目 Issue 上的会话，项目 owner 另读挂本项目（`project_id`，或工作区就是项目代码工作区）但没挂 Issue 的会话；目录权限 `sessions.read`（`PUT /v1/admin/users/{id}/permissions`，与 `knowledge.review` 同一机制）与管理员读全组织；总 bot（`org:bot`，服务令牌代它）只读清单与摘要（列表与单个），读事件 403，`visibility: self` 时什么都读不到。成员离开组织后会话留下，`member_left: true`。读别人的会话（单个、事件，以及列表里含别人的会话时每次列表一条）写审计 `session.read`，被拒的读同样写，`result: denied`。

**保留**：sync 每天一次，按策略 `sessions.retention_days`（缺省 365，0 不过期）把 `ended_at` 早于期限的会话清理成存根：删事件段、附件、检索文本与摘要，留清单（关联、起止、成员、执行者、usage）与审计 `session.purge`；存根的 `purged_at`、`purge_reason` 有值，读事件得到空数组和 `purged_at`。服务间令牌可经 `POST /internal/v1/sync/sessions/retention` `{now?}` 立即跑一次（`now` 用来指定「现在」）。

**部署**：组织会话脱敏密钥由 sync 从部署密钥派生（HMAC-SHA256，标签加组织 id）：优先 `CLOISTER_SESSIONS_KEY_FILE` / `CLOISTER_SESSIONS_KEY`（base64，至少 32 字节），否则服务间令牌 `CLOISTER_SERVICE_TOKEN`，否则 sync 拿到的 org_token 签名私钥；都没有时会话仓库关闭（接口 404），启动日志写明。换了这个来源密钥，`key_id` 随之变，之后的记号与之前的对不上。NER 检测器地址 `CLOISTER_SESSIONS_NER_ADDR`（`host:port`，明文 gRPC），每次调用超时 `CLOISTER_SESSIONS_NER_TIMEOUT_MS`（缺省 5000）。

## 租约（services/sync）

`{resource}` 为 `workspace:<id>` 或 `bot:<org_user_id>`（URL 编码），都在调用者自己的命名空间里；`bot:` 只能是自己的 org_user_id，否则 403。acquire 的 holder 必须是调用设备本身（交给任务或别的设备走 transfer）；transfer/reclaim 的目标若是设备，须是本人已批准的设备。lease.changed 推给本人所有已批准设备，持有设备那一份带 lease_token。

| 方法 | 路径 | 令牌 | 正文 | 响应 |
| --- | --- | --- | --- | --- |
| GET | `/v1/leases/{resource}` | org | — | `lease.schema.json`（不含 lease_token）；无租约 404 |
| POST | `/v1/leases/{resource}/acquire` | org | `api#/$defs/lease_acquire` | `lease.schema.json`（含 lease_token）；他人持有 409 `lease_conflict` |
| POST | `/v1/leases/{resource}/renew` | org | `api#/$defs/lease_token_body` | `lease.schema.json` |
| POST | `/v1/leases/{resource}/release` | org | `api#/$defs/lease_token_body` | `lease.schema.json`（state released） |
| POST | `/v1/leases/{resource}/transfer` | org | `api#/$defs/lease_transfer` | `lease.schema.json`（新持有者的 lease_token，generation +1） |
| POST | `/v1/leases/{resource}/reclaim` | org | `api#/$defs/lease_reclaim` | `lease.schema.json`（state reclaimed 后新租约，generation +1） |

## 云端任务（services/orchestrator，经 bothost 对外）

| 方法 | 路径 | 令牌 | 正文 | 响应 |
| --- | --- | --- | --- | --- |
| POST | `/v1/tasks` | org 或 biz:`task.launch` | `api#/$defs/task_request` | 201 `api#/$defs/task_state`；租约随之转给任务。1.9.0：`issue_id` 把任务绑到项目 Issue（本人为受托人且是项目成员、Issue 未了结且已开工、Ticket 与 Issue 记下的一致，否则 403/409）。这时它是项目任务：`workspace_id` 须为项目 id，不带 `lease_token`，不转移租约，从项目当前头开始；spec.project 记录 `{project_id, issue_id, generation, kind, assignment_id}`。`ticket_id` 必填，须是该 Issue 当前派工建出的 Ticket（引擎已同步上来），`assignment_id` 取这张 Ticket 当前的 assignment，否则 409；派工已终止也是 409。Issue 撤回、改派、了结或受托人离开项目时，任务随之取消。它的事件经本机任务转给引擎时，按项目 worker 的结构化 `report`（`ready` 带 `deliverable`）转，不按普通云端任务的 finished 记 ready |
| GET | `/v1/tasks/{task_id}` | org | — | `api#/$defs/task_state` |
| GET | `/v1/tasks/{task_id}/events?after=<seq>` | org | — | `event.schema.json` 数组，按 seq 升序 |
| POST | `/v1/tasks/{task_id}/pause` | org | — | `snapshot.schema.json`；租约归还发起设备 |
| POST | `/v1/tasks/{task_id}/resume` | org | `api#/$defs/task_resume` | `api#/$defs/task_state` |
| POST | `/v1/tasks/{task_id}/cancel` | org | — | `api#/$defs/task_state` |
| POST | `/v1/tasks/{task_id}/approve` | org | `api#/$defs/task_approve` | `api#/$defs/task_state` |
| POST | `/v1/tasks/{task_id}/answer` | org | `api#/$defs/task_answer` | `api#/$defs/task_state` |
| GET | `/v1/snapshots/{snapshot_id}` | org | — | `snapshot.schema.json` |

Cloister 内部：orchestrator 的 `/internal/v1/tasks…` 与 `/internal/v1/daily…` 端点、bothost 的 `/internal/v1/bot/watchdog`、sync 的服务令牌（`CLOISTER_SERVICE_TOKEN` 加 `X-Cloister-On-Behalf-Of` 头，含只给服务用的 `DELETE /v1/sync/bot`）只在 Cloister 服务之间使用，不属于对外契约，见各服务的 README。

任务事件（`event.schema.json`）的 `progress` 可带 `tool: { name, args_hash }`：runner 报告这次进展对应的工具调用，`args_hash` 是参数的摘要而不是参数本身。watchdog 用它判断"同一工具调用连续重复"。

`TaskSpec`（`task-spec.schema.json`）是 bothost → orchestrator 的内部契约，由 Cloister 根据 `task_request` 补齐令牌引用、执行器与 dsh 版本后生成；客户端不直接提交 TaskSpec。

## 日常 bot（services/bothost）

| 方法 | 路径 | 令牌 | 正文 | 响应 |
| --- | --- | --- | --- | --- |
| GET | `/v1/bot/instances` | org | — | `bot-instance.schema.json` 数组 |
| POST | `/v1/bot/instances` | org | `api#/$defs/bot_instance_register` | 201 `bot-instance.schema.json`（standby） |
| POST | `/v1/bot/instances/{instance_id}/activate` | org | `api#/$defs/bot_activate` | `bot-instance.schema.json`；切换流程按架构文档 4.6 |
| POST | `/v1/bot/instances/{instance_id}/handed_over` | org | `api#/$defs/bot_handed_over` | 204（1.6.0）；只有该实例所在的设备可调用，不是它发起的那次交接 404 |
| POST | `/v1/bot/messages` | org | `api#/$defs/client_message` | 202 `trigger.schema.json`（source `client`） |
| POST | `/v1/bot/actions/{action_id}` | org | `api#/$defs/action_response` | 204；确定性落账，不唤醒引擎。例外：消息带 `settlement: "report"` 时，落账后经 daily-tools 宿主接口的 `action.settled` 告诉引擎（引擎不在就拉起），这是引擎提议的设置修改唯一的生效途径 |
| POST | `/v1/bot/outbox` | org | `api#/$defs/outbox_post` | `api#/$defs/accepted`；仅本机激活实例可调用 |
| POST | `/v1/deliveries` | biz:`inbox.post:<user>` | `api#/$defs/delivery_request` | 202 `trigger.schema.json`（对方的 source `delivery`） |
| POST | `/v1/bot/local-tasks/{task_id}/answer` | org | `api#/$defs/local_task_answer` | `api#/$defs/accepted`；先到先得，已答过 409 `conflict`，过期 409；带 `cloud_task_id`（1.7.0）时任务不是本人的 404，不在 `workspace_id` 上或不是为这张卡的 Ticket 派的 400，已替别的卡顶过 409 `conflict` |
| POST | `/v1/bot/local-tasks/{task_id}/updates` | org | `api#/$defs/local_task_update` | `api#/$defs/accepted`；只有接下任务的设备可调用，按 `event.id` 幂等 |

在别处切走（1.6.0）：切换的发起方（另一台设备、企微里的「切回云端」）不是当前运行 bot 的那台设备、且那台设备在线时，bothost 先给它推 `bot.handover`，等它的引擎把改动推完、退出，设备再调 `handed_over`，然后才移动租约；最多等 `CLOISTER_BOT_HANDOVER_S`（默认 30 秒），等不到照样切，那台设备之后推上来的改动按"不持有租约"处理（变更流不收，作为冲突带 `current` 退回）。设备离线时不等。从运行 bot 的设备自己发起的切换不发这个事件，设备在调 `activate` 之前已经交出。

本机任务（1.3.0，架构文档"云端 bot 发起的本地任务"）：云端 daily 引擎的 `task.launch`（daily-tools 宿主接口 `task.local`）只在引擎握手时本人有设备在线（且 `CLOISTER_LOCAL_TASKS` 不是 `off`）才声明，此后这次运行里新开的 Ticket 都交给设备；握手时没有设备在线则照旧在云端 runner 里跑。`task.launch`在 bothost 变成推给本人所有已批准设备的 `local_task` 事件（`op: launch`）。没有在线设备时直接回 `{accepted: false, reason}`，引擎让主会话告诉用户可改派云端或等设备上线，不替用户决定。设备弹确认卡，用户选工作区并同意或拒绝（`answer`）；第一个回答生效，其余设备收到 `op: settled` 关卡片；超过 `expires_at`（`CLOISTER_LOCAL_TASK_ANSWER_S`，默认 300 秒）没人回答按拒绝处理。之后的 `task.input`/`task.stop` 以 `op: input`/`stop` 只推给接下任务的设备；该设备把 worker 事件逐条 `updates` 回来，bothost 存下并转成 `task.update` 给引擎，引擎不在时拉起 runner 后重放，直到引擎确认。

改派云端（1.7.0）：设备也可以把这件事派成云端任务——在自己持有租约的组织工作区上 `POST /v1/tasks`，`ticket_id` 取 launch 事件里的 `ticket_id`——再以 `{accepted: true, workspace_id: <组织工作区>, cloud_task_id}` 回答。此后这个云端任务的事件代替 worker 的 `updates`，由 bothost 转成 `task.update` 给引擎（关联之前已有的事件在回答时补上），引擎经主会话把进展、审批与提问转告本人；设备不能再为它 `updates`（403），引擎的 `task.input` 不送达，`task.stop` 取消云端任务。暂停、继续、审批仍在设备的任务卡片上做（见"云端任务"一节）。

## 企微消息回调（services/bothost）

企微自建应用"接收消息"的 URL。没有令牌：按企微的方式验签（`msg_signature` = SHA-1(sort(Token, timestamp, nonce, 密文))）并用 EncodingAESKey 解密，验不过返回 401。

| 方法 | 路径 | 令牌 | 正文 | 响应 |
| --- | --- | --- | --- | --- |
| GET | `/v1/wecom/callback?msg_signature=&timestamp=&nonce=&echostr=` | none | — | 明文 `echostr`（企微保存回调配置时的 URL 校验） |
| POST | `/v1/wecom/callback?msg_signature=&timestamp=&nonce=` | none | 企微的加密 XML | `success`。成员单聊的文字消息成为 `wecom` Trigger（按 `MsgId` 幂等）；卡片按钮点击（`template_card_event`）和对编号文本的数字回复直接落账，不唤醒引擎；带 `ChatId` 的群消息成为总 bot 的 `wecom-group` Trigger |

OutboxMessage 的去向：`channel.source` 为 `wecom` 的发到企微（同时照常发到本人各设备）；`client` 通道上目的为 attention 的也推到企微，result 只在本人没有设备在线时推；这类推送受策略 `channels.proactive_push` 与 `daily_bot.proactive_push_hours` 约束。带 confirm / reject / later 的消息发成按钮卡片，卡片不可用时退化为编号文本。任一处落账后，本人各设备收到 `outbox.settled`。

## 网关策略（services/gateway-policy，供 `gatehouse-cloister`）

| 方法 | 路径 | 令牌 | 正文 | 响应 |
| --- | --- | --- | --- | --- |
| POST | `/v1/gateway/resolve` | gw | `gateway-context#/$defs/resolve_request` | `gateway-context.schema.json`；令牌无效 401，越权 403。也接受编排器为成员云端 daily 回合进程签发的 `gateway.token`（scope gateway）：`instance_id` 为成员活跃的云端 BotInstance，分级 internal，`executors.local.enabled=false` 不拦它（只拦设备上的令牌）。与 Gatehouse 的出入：org 模式的 Gatehouse 暂不使用应答里的 `byo_api` 和 `redaction`（脱敏仍按网关本机配置）；连廊策略没有模型 token 预算（`executors.cloud.budget` 是云端任务的），`budget` 不填 |
| POST | `/v1/gateway/audit` | gw | `api#/$defs/audit_ingest` | `api#/$defs/accepted` |

## 控制台（管理员）

控制台登录落地前用部署时配置的管理员令牌（`CLOISTER_ADMIN_TOKEN`），下表 "令牌" 记作 `admin`。管理员令牌是共用的，调用时可以带 `X-Admin-Name: <名字>` 说明是哪位管理员：1 到 64 个字母、数字、空格或 `. _ @ -`，非 ASCII 的名字按 UTF-8 百分号编码；审计记录的 `actor` 记为 `admin:<名字>`，不带时仍是 `admin`，格式不对 400 `invalid_request`。

| 方法 | 路径 | 令牌 | 正文 | 响应 |
| --- | --- | --- | --- | --- |
| GET | `/v1/admin/devices?state=` | admin | — | `api#/$defs/device` 数组，带成员的 `display_name` |
| POST | `/v1/admin/devices/{device_id}/approve\|reject\|revoke` | admin | — | `api#/$defs/device`；推 `device.state`（`device_state` 为 `approved`、`rejected` 或 `revoked`），revoke 另推 `wipe`；审计 `actor` 见上文 `X-Admin-Name` |
| PUT | `/v1/admin/users/{org_user_id}/permissions` | admin | `{permissions: string[]}` | 目录权限整体替换（1.9.0，首个权限 `knowledge.review`：评审组织知识修订），记审计 |
| GET | `/v1/admin/audit?actor=&action=&since=&limit=` | admin | — | `audit-record.schema.json` 数组，按时间倒序 |
| GET | `/v1/admin/health` | admin | — | watchdog 最近一次探测：`{ target, ok, detail?, checked_at, changed_at }` 数组；`watchdog` 一行是它自己的心跳。watchdog 从没写过心跳（没在跑）时也有 `watchdog` 一行：`ok: false`、`detail: "watchdog 未运行"`，时间为这次应答的时间，这时其它服务没有人在探测 |
| GET | `/v1/admin/org-bot/decisions?would_accept=true\|false\|all&limit=` | admin | — | 总 bot 的决策，默认只列"would accept"：`{ decision_id, trigger_id, kind, would_accept, reason?, at, source, chat_id, actor, text, addressed? }` 数组，按时间倒序 |
| POST | `/v1/admin/users/{org_user_id}/remove` | admin | — | `{ job_id, mode, devices }`；管理员移除成员，效果同成员自己 `leave`，审计为 `org.remove`。已退出 409，查无此人 404 |
| GET | `/v1/admin/users/{org_user_id}/export` | admin | — | 退出时按策略做的导出是否存在、多大：`{ org_user_id, job_id, created_at, has_workspace, counts }`，不含内容；没有导出 404 |
| GET | `/v1/admin/users/{org_user_id}/export/records` | admin | — | 导出的内容（同成员取回的 `export`）。只有策略 `memory.admin_access` 为 `read` 时可读，否则 403 `forbidden`；读取与被拒都记审计 `memory.read` |
| GET | `/v1/admin/users/{org_user_id}/export/workspace` | admin | — | bot 工作区的 gzip tar，权限同上；导出里没有则 404 |
| DELETE | `/v1/admin/users/{org_user_id}/export` | admin | — | 204；不再需要时删除导出，审计 `memory.destroy` |
| POST | `/v1/admin/invites` | admin | `api#/$defs/invite_request` | 201 `api#/$defs/invite`，带 `code`（1.8.0）：给一位成员发单次有效的邀请码，`org_user_id` 写他在企微通讯录里的帐号（企微通道靠它认人），默认 7 天有效（`expires_in_s` 60 秒到 30 天）。码只在这次应答里出现，库里只存哈希；丢了就撤销重发。1.14.0 起应答还带 `join_link`：`alcove://plugin/@precinct/cloister/join?server=<CLOISTER_PUBLIC_URL>&invite=<码>`，成员在装了 Alcove 的电脑上点开，组织插件填好地址和码、成员确认后加入；它含码，同样只在这次应答里出现。审计 `invite.create` |
| GET | `/v1/admin/invites?state=open\|used\|revoked\|expired\|all&org_user_id=&limit=&before=` | admin | — | `api#/$defs/invite` 数组（不含码），按创建时间倒序；先按条件筛再取 `limit` 条（默认 200，最多 1000），下一页把这页最后一张的 `invite_id` 作 `before` 传回。`state` 写错是 400 |
| DELETE | `/v1/admin/invites/{invite_id}` | admin | — | 204；撤销没用过的邀请码（已撤销的再撤也是 204），审计 `invite.revoke`。已用过 409 `conflict`（要撤销的是它登记的设备），查无此码 404 |
| GET | `/v1/admin/policy/layers` | admin | — | `policy#/$defs/layer` 数组 |
| PUT | `/v1/admin/policy/layers/{level}/{target}` | admin | `{ "rules": policy#/$defs/rules }` | `{ "policy_version": n }`；推 `policy.updated`。三级合并上线前只接受 `edition` |

## 健康

| 方法 | 路径 | 令牌 | 响应 |
| --- | --- | --- | --- |
| GET | `/v1/health` | none | `{"status":"ok","version":"<api 版本>"}` |

## M7 项目 Source（内部）

`POST /internal/v1/bot/project` 由项目服务使用服务 Bearer 调用。请求见 `api#/$defs/project_command`，响应为 HTTP 202 和 `api#/$defs/project_command_result`。

| 命令 `kind` | 额外字段 |
| --- | --- |
| `issue.assigned` | `title`、`text`、`deliverable: file \| code \| answer`、`review`。`workspace_id` 缺省为项目 ID。代码类还带 `repo: owner/name`。 |
| `issue.comment` / `issue.review` | `text`，可选 `human`。CI 失败用 `issue.review`、`actor: "project"`。 |
| `thread.stop` | `reason`。用于取消本轮和改派。 |
| `thread.closed` | `outcome: "merged" \| "closed"`。用于交付采纳与 Issue 关闭。 |
| `issue.notify` | `text`。`org_user_id` 指收件人；走现有设备和企微 Outbox。 |
| `issue.completed` | 可选 `title`。1.11.0：Issue 完成（交付被接受，不论云端、设备还是外部接收端）时发；只给总 bot：bothost 以总 bot 身份读这个 Issue 下的会话（`GET /v1/sessions?issue=`，只有清单与摘要，记审计），作为 `meta.kind: issue.completed` 的 Trigger 交给它，`meta.sessions` 每项 `{id, member, member_name?, kind, executor, status, generation?, length, summary_seq?, summary?}`（摘要截到 4000 字，至多 20 个会话）。 |

公共字段为 `event_id`、`project_id`、`issue_id`、`generation`、`expected_ticket_id`（显式字符串或 null）、`org_user_id`、`actor` 和 `kind`。可传 RFC 3339 的 `at` 和本代的 `expected_trigger_id`。同一个事件重试须保留完整正文。HTTP 202 表示已持久化。同 ID 不同正文、旧代次、错误 Trigger 或 Ticket 返回 409。首派从第 1 代起，改派先提交旧代 `thread.stop`，再提交下一代 `issue.assigned`。分派时 Ticket 为 null；评论和评审带当前 Ticket。终止命令可在项目投影尚未读到 Ticket 时传 null，bothost 按当前代次补上已经确认的 Ticket。

分派结果含 `trigger_id` 和 `after_seq`，其中 Trigger ID 是 `trg_project_` 加 `sha256(event_id)` 的前 32 个小写十六进制字符。Trigger 的引擎 Source 是 `org`、主 Thread 是 `{source:"org",id:"issue:<issue_id>"}`，原 Source 在 `meta.cloisterSource`，代次在 `meta.generation`。文件、代码及需评审的答复在起始 Trigger 带 `review: true`。

项目服务按负责人持久化 Sync 游标。用服务 Bearer 和 `X-Cloister-On-Behalf-Of: <org_user_id>` 读取 `GET /v1/sync/bot/changes?after=<seq>&limit=500`。每页按 `seq` 处理成功再持久化 `last_seq`。项目 Issue 的 Thread key 为 `org:issue:<issue_id>`。解析 `row.value`（SQLite 通常为 JSON 字符串），用当前分派的 Trigger ID 与下列信息关联，`after_seq` 之前的行不能建立新代关联。

- `thread` 的 `row.key` 和 `value.subscriptions` 给出 Thread 及其订阅 Ticket。
- `decision` 的 `row.thread` 与 `value.triggerIds` 给出决策关联，`value.kind` 和 `value.reason` 给出结论与理由。
- `ticket` 的 `value.origin.triggerId` 确认 Ticket 属于本代分派，最新 `value.assignments[].report` 提供状态及 `deliverable`。

### 引擎通道

云端 DailyHost 依序发送 `source.deliver`、`thread.stop`、`thread.closed`。端侧 Trigger 仍经 `bot.turn`，生命周期命令经 `bot.project.command`。设备主力的 `thread.stop` 可在普通回合未回执时发出，下一普通回合等停止命令确认后再发。命令的 `params.thread` 使用引擎 ThreadRef，`eventId`、`expectedTriggerId`、`expectedTicketId`、`generation` 在重试时保持一致；合法结果为 `{ended: string[]}`。设备成功处理后以 org_token 调用 `POST /v1/bot/project/commands/{event_id}/ack`，正文 `{turn_id}`。切换主实例时，未确认命令随普通回合重新投递。

项目 Worker 由 bothost 派到编排器。云端引擎的 `host.hello` 声明 `task.project` 后，可在 `task.launch` 传 `origin:"project"`、`triggerId` 和 `{taskId,assignmentId,ticketId,title,prompt}`。`taskId` 等于 `assignmentId`。端侧使用同一正文调用 `POST /v1/bot/project/tasks`，再以 `POST /v1/bot/project/tasks/input` 发送 `{taskId,inputId,text}`，或用 `POST /v1/bot/project/tasks/stop` 发送 `{taskId,reason?}`。三个端点用当前主力设备的 org_token。

编排器的结构化 `report` 事件进同一 Assignment 的 `task.update`，`ready` 带 `deliverable`。云端引擎通过 RPC 回执，端侧用 `GET /v1/bot/project/tasks/updates` 取得 `{updates:[{seq,taskId,ticketId,event}]}`，逐条传给引擎，成功后 `POST /v1/bot/project/tasks/updates/ack`，正文 `{seq}`。设备接到 `task.event` 时可拉取，重连和成为主力时也应补拉。评审意见继续投递到同一 Assignment。Worker 已暂停或正常退出时，bothost 按当前 run 恢复同一编排器 task，再用原 input ID 投递。
