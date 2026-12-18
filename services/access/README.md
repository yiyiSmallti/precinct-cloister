# services/access

Cloister 接入层（PRD 3.1，验收 C1）：企微登录或邀请码加入组织、设备注册与审批、org_token 签发/刷新/撤销、工作区密钥下发、策略下发与推送、设备事件流，以及控制台最小管理端点。接口见 [`contracts/v1/api.md`](../../contracts/v1/api.md) 的"接入"和"控制台"两节，请求与响应都按 contracts v1 校验。

## 运行

```sh
npm install                      # 仓库根目录，Node ≥ 22.18
DATABASE_URL=postgres://... CLOISTER_KEK=... CLOISTER_SIGNING_KEY="$(cat key.pem)" \
CLOISTER_ADMIN_TOKEN=... WECOM_CORP_ID=... WECOM_AGENT_ID=... WECOM_SECRET=... npm run access
# 没有企微自建应用（只用智能机器人）时不设 WECOM_*，成员用邀请码加入
```

单机部署见 [`deploy/compose`](../../deploy/compose/README.md)，必填变量和跨服务同值的变量见[仓库首页的总表](../../README.md#必填变量总表)。接 Gatehouse 时，`CLOISTER_GATEWAY_SECRET` 与 Gatehouse 进程的 `GATEHOUSE_CLOISTER_SECRET` 填同一个值；`CLOISTER_GATEWAY_URL` 不配的话，成员本机的组织工作区会被拒绝启动。启动时自动执行 `migrations/`，并在没有 edition 策略时写入默认策略（`CLOISTER_EDITION_POLICY_FILE`，缺省用 contracts 里的示例策略）。

| 变量 | 说明 |
| --- | --- |
| `DATABASE_URL` | Postgres |
| `CLOISTER_PUBLIC_URL` | 本服务对外地址；企微回调为 `<地址>/v1/access/wecom/callback`，域名须是企微应用的可信域名 |
| `CLOISTER_ORG_ID` | 组织 id，写进 org_token |
| `CLOISTER_SIGNING_KEY` / `CLOISTER_SIGNING_KEY_FILE` | Ed25519 私钥（PKCS#8 PEM），签 org_token |
| `CLOISTER_KEK` | 32 字节 base64，工作区密钥落库前用它 AES-256-GCM 加密 |
| `CLOISTER_ADMIN_TOKEN` | 控制台登录上线前的管理员令牌 |
| `CLOISTER_ORG_ADMINS` | 组织管理员账号（成员 id，逗号分隔，大小写要一致）。设了就只有这些账号是组织管理员：库里记成 `org_admin`、`org_owner` 的其他账号按普通成员算，给其他账号的 `directory.manage` 不生效，`PUT /v1/admin/users/{id}/role` 和 `/permissions` 也会拒绝这样的授予（409）。`dept_lead` 和其余单项权限不受影响，库里的角色不改。不设则只看库里的角色。access、sync、project 要同值 |
| `WECOM_CORP_ID` / `WECOM_AGENT_ID` / `WECOM_SECRET` | 企微自建应用，扫码加入用；不设则没有扫码加入，成员用邀请码加入 |
| `WECOM_API_BASE` / `WECOM_OPEN_BASE` / `WECOM_LOGIN_BASE` | 企微接口地址，e2e 指向假企微 |
| `CLOISTER_GATEWAY_SECRET` | gatehouse-cloister 调 `/v1/gateway/*` 时带的服务密钥；不设则这两个接口返回 503 |
| `CLOISTER_GATEWAY_URL` | 下发给设备的 Gatehouse 地址（`gateway_token` 响应的 `gateway_url`） |
| `CLOISTER_CLIENT_REDIRECT_ALLOW` | 允许接收企微 code 的客户端回跳地址（正则），默认只允许本机回环与 `alcove://` |
| `CLOISTER_WEB_BOARD_URL` | 网页看板（project 服务的 `/board`）的对外地址；设了才开放网页登录 `/v1/access/web/*`，还需要企微自建应用。网页登录的回调 `<CLOISTER_PUBLIC_URL>/v1/access/web/callback` 同样要在可信域名下 |
| `GITEA_ADMIN_TOKEN` / `GITEA_ADMIN_TOKEN_FILE` | Gitea 管理员令牌（1.15.0）；和 Gitea 地址一起设了才开放 `POST /v1/access/forge-credential`，否则它返回 404 |
| `CLOISTER_GITEA_ADMIN_URL` | access 调 Gitea API 的地址（可以是内网），缺省依次取 `CLOISTER_WEB_GITEA_API_URL`、`GITEA_URL` |
| `CLOISTER_GITEA_PUBLIC_URL` | 下发给设备的 Gitea 网页地址（`forge_credential.base_url`，git over HTTPS 用），缺省依次取 `CLOISTER_WEB_GITEA_URL`、`GITEA_PUBLIC_URL`、上面的 API 地址 |
| `CLOISTER_WECOM_AUTO_PROVISION` | 为 `true` 且配了 Gitea 管理员令牌时，邀请加入的成员自动开 Gitea 账号（1.15.0）；邮箱域名取 `GITEA_PROVISION_EMAIL_DOMAIN`，缺省为看板或本服务的主机名 |

## 设计要点

- 企微流程：客户端打开 `/v1/access/wecom/authorize`，跳转企微扫码（或企微内网页授权），企微回跳本服务的 callback，本服务再把 code 转给客户端的本机回环地址，客户端用 code 调 `/v1/access/join`。code 单次有效；非组织成员（只有 openid）不能加入。
- 邀请码（没有企微扫码登录的组织，例如只接了智能机器人、拿不到可信域名）：管理员 `POST /v1/admin/invites` 给一位成员发码，写明他在企微通讯录里的 userid、名字和部门；成员在客户端填码，`/v1/access/join` 带 `invite_code`。持码的人就以这个身份加入，所以码要私下给本人，设备审批照常。码是 20 位 Crockford base32（100 位随机），只存 SHA-256，只在创建的应答里出现；加入时在登记设备的同一个事务里用掉，所以只能用一次、两台设备同时用也只成一台，加入被拒时不算用过。默认 7 天过期，可撤销。创建的应答（以及目录管理员在看板领取邀请码的页面）还给一个加入链接 `alcove://plugin/@precinct/cloister/join?server=<CLOISTER_PUBLIC_URL>&invite=<码>`（1.14.0）：成员在装了 Alcove 的电脑上点开，组织插件填好地址和码，成员确认后加入，不用自己填；所以 `CLOISTER_PUBLIC_URL` 要写成员电脑能访问到的地址。链接含码，和码一样只出现这一次、要私下给本人。userid 写错时这个人在企微里发的消息对不上他，服务端没有企微接口可以核对。
- 成员的其它设备（1.15.0）：成员第一台设备用邀请码加入、获批后，再加 Alcove 设备不需要新的邀请。新设备的 Alcove 把自己的 mesh 身份（mesh 设备 id 和公钥）交给已获批的那台，那台调 `POST /v1/access/device-enrollments` 换一个登记码（10 分钟、单次有效、绑定这位成员和这个 mesh 身份，只存哈希，审计 `device.enrollment_create`）；新设备用 `/v1/access/join` 带 `enrollment_code` 和自己的 `mesh` 加入，mesh 身份对得上才行。新设备直接获批，`decided_by` 记 `device:<担保设备>`，并绑定这个 mesh 身份（等同做过一次 member-claim）。兑换时在成员的行锁下再确认担保设备仍是 approved、成员没有退出；`max_devices_per_user` 照算，被拒时码不算用过。
- Gitea（1.15.0）：配了 `GITEA_ADMIN_TOKEN` 和 `CLOISTER_WECOM_AUTO_PROVISION=true` 时，邀请加入在同一个事务里给成员排一个开户任务（`forge_provision_jobs`，已有 `forge_member_mappings` 的不排），提交后马上做一次，失败按指数退避（最长 1 小时）、每分钟扫一次重试，所以 Gitea 出错不会让加入失败。开户复用 project 原来的企微自动开户逻辑（`src/gitea-admin.ts`，两边共用）；账号的随机密码用 `CLOISTER_KEK` 加密存在 `forge_member_mappings.password_enc`，因为 Gitea 只允许以用户本人 basic auth 创建访问令牌。之前企微自动开户的账号没有存密码，第一次取凭据时用管理员接口重设一个。`POST /v1/access/forge-credential` 给已获批的设备签一个名为 `alcove-<device_id>` 的令牌（`write:repository`、`read:user`），先删同名旧令牌再建，库里只记令牌名；设备被撤销、拒绝或成员退出后，后台扫描删掉对应令牌。账号还没开好返回 409 `forge_not_ready`。
- 设备审批由策略 `devices.require_admin_approval` 决定；`devices.max_devices_per_user` 限制每人设备数。待审批期间 refresh 返回 403 `device_pending`；被拒绝或撤销后返回 401 `revoked` + `wipe`，`device_state` 写明是 `rejected` 还是 `revoked`。设备进入待审批时，加入提交后给每位组织管理员（`org_role` 为 `org_admin` 或 `org_owner`、未退出）在 bothost 的企微发送队列 `bot_wecom_out` 里排一条消息，由 bothost 发出，带看板设备页 `<CLOISTER_WEB_BOARD_URL>/board/#/devices`；没有这张表（没部署 bothost）、没有管理员或管理员没有企微账号时不发，记日志。
- org_token：EdDSA JWT，15 分钟，claims 为 org_id、sub（org_user_id）、device_id、policy_version。每次请求还会查设备状态，所以撤销立即生效，返回 401 `revoked` + `wipe: true`。
- refresh_token：只存 SHA-256，单次使用、每次轮换；用过的再用返回 401。
- 工作区密钥：每用户一把 AES-256 key，落库时用 KEK 加密；随 grant 下发，`not_after` = 现在 + 策略 `workspaces.local_org_workspace.offline_grace_days`（默认 7 天）。
- 本机跑组织工作区：设备先在 sync 登记工作区（`PUT /v1/sync/workspaces/{ws}`），再用 `POST /v1/access/gateway-token` 换 1 小时有效的 `gateway_token`（只存哈希，绑定设备、工作区和 data_class）。策略关掉本机执行（`executors.local.enabled` 或 `workspaces.local_org_workspace.enabled` 为 false）时返回 403 并记审计。Gatehouse 经 gatehouse-cloister 调 `/v1/gateway/resolve` 换 GatewayContext；设备被撤销或令牌过期返回 401。`/v1/gateway/audit` 按记录 id 幂等写入审计。架构里网关策略是单独的 gateway-policy 服务，一期先放在 access 里。
- 事件流：`device_events` 表加 `LISTEN/NOTIFY`，多副本都能推送；SSE 支持 `Last-Event-ID` 续传。
- 审计：设备注册（含拒绝）、审批、撤销、退出、策略变更都写 `audit` 表，记录形状为 contracts `AuditRecord`。管理员令牌是共用的；控制台调用带 `X-Admin-Name` 时操作人记 `admin:<名字>`，不带记 `admin`。
- 退出组织（PRD F7）：`POST /v1/access/leave`（成员）或 `POST /v1/admin/users/{id}/remove`（管理员）在一个事务里把成员标为已退出、撤销他的全部设备并各发 `wipe`、停用工作区密钥、删掉 gateway_token，并按当时的策略 `memory.on_leave` 留一条 `leave_jobs` 给 bothost 处理云端数据。导出是成员自己的：随这次退出被撤销的设备用最后一个 refresh_token 调 `POST /v1/access/export`（及 `/export/workspace`）取回。管理员在 `/v1/admin/users/{id}/export` 看到它存在与大小、可以 `DELETE`；内容（`/export/records`、`/export/workspace`）只有策略 `memory.admin_access` 为 `read` 时可读。退出的人可以重新加入，密钥用新版本；上一次的云端数据还没清完时加入返回 409。
- 控制台只读端点：`GET /v1/admin/health`（watchdog 的探测结果与心跳）、`GET /v1/admin/org-bot/decisions`（总 bot 的 would accept）。两张表分别属于 watchdog 和 bothost；decisions 表不存在时返回空数组，health 在没有 watchdog 心跳时（表不存在或没有 `watchdog` 行）返回一行 `watchdog` `ok: false`「watchdog 未运行」。`GET /v1/admin/devices` 带成员的 `display_name`。

## 暂未包含

- 策略三级合并（edition → 部门 → 用户，下级只能收紧）属于 services/org（M5）；现在只下发 edition 层，`PUT /v1/admin/policy/layers` 也只接受 edition。
- 企微通讯录同步、控制台登录与前端、工作区密钥轮换。
