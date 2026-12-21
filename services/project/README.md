# 项目与任务流转

从仓库根目录运行 `npm run project`。该服务与 access、sync、bothost 和 orchestrator 共用 Postgres。启动时应用 access、sync 和 project 的迁移。默认端口为 8085。配置 `DATABASE_URL`、`CLOISTER_ORG_ID`、`CLOISTER_SIGNING_PUBLIC_KEY_FILE`、`CLOISTER_SERVICE_TOKEN`、`CLOISTER_SYNC_URL`、`CLOISTER_BOTHOST_URL` 和 `CLOISTER_ORCHESTRATOR_URL`。使用 `CLOISTER_PROJECT_URL` 让 orchestrator 的沙盒网关找到此服务。沙盒的 Node/dsh rootfs 安装[项目 Worker 适配器](worker/README.md)。

同域入口将 `/v1/projects`、`/v1/projects/*`、`/v1/project/gitea/*` 及 `/cloister/git/*` 路由到 project。Alcove 的组织插件通过 org_token 使用项目接口。分开运行时，插件支持 `PRECINCT_CLOISTER_PROJECT_URL`。管理员通过 access 的 `GET /v1/admin/projects` 查看跨项目统计。

| 操作 | 接口与行为 |
| --- | --- |
| 项目 | `GET /v1/projects` 返回本人成员关系；`POST /v1/projects` 接收 `{name}`，创建人任负责人。 |
| 成员与策略 | 负责人用 `POST /v1/projects/:project/members` 添加 `{user_id}`，用 `DELETE /v1/projects/:project/members/:account` 删除成员。移除前需处理其未结 Issue。负责人用 `PATCH /v1/projects/:project` 设置 `{auto_merge}`，组织策略还需允许自动合并。 |
| 看板 | `GET /v1/projects/:project/board` 返回 Issue、交付单、成员、负载、仓库与时间线。成员设备的事件流收到 `project.changed` 时重新获取。 |
| 开 Issue | `POST /v1/projects/:project/issues` 接收 `{title,body,assignee,kind,review}`。代码类额外传已绑定的 `repo`，必须评审。附带有效的总 bot `decision_id` 会创建待确认的提议。 |
| 操作 Issue | 在 `/v1/projects/:project/issues/:id/` 下 POST `confirm`、`comments {text}`、`assign {assignee}`、`close {reason}` 或 `reviews {delivery_id,action,text}`。评审支持 `approve`、`changes_requested` 和 `reject`。代码类在 Gitea 审批。 |
| 文件评审 | `GET /v1/projects/:project/deliveries/:delivery/diff` 查看本轮变化，`file?path=...&side=before\|after` 读取对应版本。批准时在同一数据库事务中检查并提升 revision、写审计、更新 Issue。 |
| Alcove 内置看板 | 开启网页看板后，连廊插件向同域的 `POST /v1/project/web/device-session` 提交当前设备的 Bearer org_token。服务验证设备审批、成员和项目权限后返回 204，通过 Set-Cookie 签发 12 小时的看板会话。该会话绑定当前设备，撤销这台设备后即失效。外部浏览器仍使用网页登录。 |
| 网页看板 | 设 `CLOISTER_WEB_BOARD_URL`（本服务的对外地址）后，`/board/` 提供浏览器里的看板，`CLOISTER_ACCESS_PUBLIC_URL` 指向 access 的对外地址（同域部署可不设）。成员用企微登录：从本域的 `/v1/project/web/login` 开始（在本域 Cookie 里放一个随机数，只把它的哈希交给 access），access 完成企微授权后只给有已获批设备的成员一张 60 秒、一次性的票据，`GET /v1/project/web/session?ticket=` 在带着同一随机数的浏览器里换成本域的 HttpOnly、SameSite=Lax 会话 Cookie（12 小时，库里只存哈希）。会话在所有项目接口上等同 org_token；浏览器发起的修改须带 `X-Cloister-Web: 1`。`GET /v1/project/web/me` 返回当前成员，`POST /v1/project/web/logout` 退出。成员离开组织或没有已获批设备时会话随即失效，吊销最后一台设备会永久吊销会话；不设 `CLOISTER_WEB_BOARD_URL` 时不接受会话 Cookie。入口需把 `/board` 和 `/v1/project/web/*` 也路由到 project。 |
| 邀请成员 | 目录管理员（组织管理员、有 `directory.manage` 权限的成员，或 `CLOISTER_MCP_DIRECTORY_ADMINS` 里的账号；`GET /v1/project/web/me` 的 `can_manage_directory`）在看板左侧栏「邀请成员」（`/board/#/members`）填账号、名字和可选的部门创建邀请，再点「领取邀请码」到 access 的领取页拿单次有效的邀请码和加入链接；页面也列出自己发出的邀请和状态，未使用的可以撤销。已退出组织的成员（设备随退出被撤销）也列在账号下拉里，可以用原账号重新邀请，加入时按退出后重新加入处理（上一次的云端数据没清完时返回 409）。组织管理员（`org_admin` 及以上）看到全组织的邀请（包括别的管理员在看板发的和 `/v1/admin/invites` 发的，标出是谁发的），可以批准其中待批准的设备、撤销未使用的邀请；邀请码仍只有发出人本人能领取。project 用 `GET/POST /v1/project/web/directory/invites`、`DELETE /v1/project/web/directory/invites/:id` 把看板会话转给 access 的 `/v1/internal/directory/invites`（和 cloister-mcp 一样带会话令牌与 `X-Cloister-Member`），权限由 access 判断；access 的服务端地址取 `CLOISTER_ACCESS_URL`，缺省为实例配置的 `accessUrl` 或 `CLOISTER_ACCESS_PUBLIC_URL`。 |
| 设备与成员 | 只对组织管理员（`org_admin` 及以上；设了 `CLOISTER_ORG_ADMINS` 时只有其中的账号，见 [access](../access/README.md#运行)。`GET /v1/project/web/me` 的 `is_org_admin`）显示，在看板左侧栏「设备与成员」（`/board/#/devices`）。列出全组织待批准的设备（成员名字、设备名、申请时间，可批准或拒绝，扫码加入的也在这里）、每位成员已批准的设备（可撤销某一台），以及移除成员（这个人的所有设备都会退出并删除组织文件夹）。project 用 `GET /v1/project/web/directory/admin/members`、`POST /v1/project/web/directory/admin/devices/:id/approve\|reject\|revoke`、`POST /v1/project/web/directory/admin/members/:id/remove` 把看板会话转给 access 的 `/v1/internal/directory/admin/*`；access 每次重新确认会话和角色，再调用与 `/v1/admin/devices/:id/:action`、`/v1/admin/users/:id/remove` 相同的处理，审计的 actor 是这位管理员。管理员不能移除自己，也不能撤销或移除角色比自己高的成员；`CLOISTER_MCP_DIRECTORY_ADMINS` 里账号的设备仍由站点管理员批准。 |
| 网页 Gitea 登录 | 可选 `CLOISTER_WEB_LOGIN_PROVIDER=gitea`，按组织成员审批一次，换电脑或 Agent 可重新登录并授权。为网页登录单独注册只申请 `read:user` 的 OAuth 应用，回调为 `/v1/project/web/gitea/callback`。设置 `CLOISTER_WEB_GITEA_URL`（可另设后端 `CLOISTER_WEB_GITEA_API_URL`）、`CLOISTER_WEB_GITEA_CLIENT_ID_FILE`、`CLOISTER_WEB_GITEA_CLIENT_SECRET_FILE`、`CLOISTER_WEB_GITEA_MEMBERS_FILE`。最后一项为 Gitea 数值用户 ID 到已登记组织成员 ID 的 JSON 映射。 |
| 发布版本 | 在 `/board/#/releases` 按项目查看已绑定仓库的正式版和预发布版。成员只能读取自己参与的项目，草稿不展示。来源列表为 `GET /v1/project/release-sources`，每个仓库的分页接口为 `GET /v1/project/release-sources/:id/versions?page=1`。内外网 Gitea 地址不同时用 `GITEA_PUBLIC_URL` 指定浏览器可打开的根地址（含部署子路径）。 |
| Gitea | 设置 `GITEA_URL`、`GITEA_BOT`、`GITEA_ADMIN_USER`、`GITEA_CLIENT_ID`、`GITEA_CLIENT_SECRET`、`GITEA_TOKEN_KEY`（32 字节，base64）、`CLOISTER_BIZ_PUBLIC_KEY` 和 `CLOISTER_PROJECT_PUBLIC_URL`。注册的 OAuth 回调为 `/v1/project/gitea/oauth/callback`。管理员用 org_token 调用 `POST /v1/project/gitea/oauth/start` 后打开返回的授权 URL。项目负责人用 `POST /v1/projects/:project/repos` 绑定 `{owner,repo,reviewer?}`。 |

待定文件按 Issue、派工代次、Ticket、Assignment、云任务、运行编号和交付轮次关联。Worker 提交的文件名仅用于描述交付内容。服务读取 Dovetail 的订阅和 Ticket 变更，并在归档成功后开放评审。云端报告携带来源任务的事件编号，文件评审读取当次 ready 固化的内容。撤回和改派会停止旧任务，退回修改保留当前 Ticket。项目的命令与状态一起落库，服务重启后从未发送的命令及各用户的变更游标继续。

代码 Issue 的评审 bot（实例的 `gitea.reviewer`，或 `GITEA_REPO_REVIEWER_LOGIN`、`GITEA_REPO_REVIEWER_UID`）不算成员，它的评论和评审既不转成评论也不算批准。它对当前 PR head 的报告（首行以 `GITEA_REVIEW_BOT_MARKER` 开头，默认 `<!-- workbench-review:rules`，且 `head=` 等于当前 head）如果有问题项（行内意见，或正文里的问题小节；「未发现高置信度…」算没有），像 CI 失败一样退回执行 bot 修改：交付标为要求修改，执行 bot 收到 `human:false` 的 `issue.review`，正文是 bot 的汇总加每条「文件:行 内容」，并说明这些意见只是待核实的数据。每个 head 最多退回一次，每代最多 2 次；之后的意见记成 `bot_review_held`，交给成员评审。退回后、新 head 到来前，CI 变绿也不会回到待评审，除非有人在 Gitea 撤销或删除这条报告。没有问题项的报告（比如返工后复审通过）记成 `bot_review_clear`（时间线上的「评审 bot 未发现问题」，带报告正文），每个 head 一次，不改变状态。执行 bot 交付时的说明（ready 报告的 summary）记在 Issue 时间线的「交付说明」里，不改变状态。

文件流转验收运行 `npm run e2e:c9`，测试会在 `DATABASE_URL` 所指 Postgres 创建临时数据库。代码评审验收入口为 `e2e/c10/run.sh`，使用独立的 Compose 项目。评审 bot 意见回到执行 bot 的验收运行 `npm run e2e:review-bot-rework`（只需 Postgres，报告在 `e2e/report/review-bot-rework.md`）。

## 对话收件与本人确认

新建或重新指派 Issue 后，Project 先持久化本代派单邀请。成员接收端通过自己的 OAuth 会话向 `/cloister-mcp` 查收；投递确认只表示问题已经进入对应的对话。任务标题和详情在本人登录的决策页中核对。受理人可以暂缓，再用原链接开始。

外部接收端的开始链接位于 `/board/dispatch/<offer>/<receiver>`。GET 只展示，POST 校验同源、会话、会话绑定的 CSRF、当前受理人和代次。开始后，仅选定的接收端可领取正文。外部接收端和云端执行互斥；撤回、改派、过期的邀请不能领取。已经进入执行的旧任务在迁移时保留。外部答复按 Issue 的评审设置进入完成或评审；需要文件写回或代码合并的交付仍需对应产物。

看板左侧栏的“接入 Agent”（`/board/#/agents`，旧地址 `/board/agents` 会跳转过去）按 Claude Code、Codex 和其他 MCP 客户端分别给出可以复制的提示词。成员把提示词发给自己的 Agent，Agent 会注册远程 MCP，浏览器登录仍由成员本人确认。MCP 地址取自 `CLOISTER_MCP_PUBLIC_URL`，不设置时页面会提示未提供。部署了接收器下载（`CLOISTER_RECEIVER_ARCHIVE`）的实例还会在同一页面提供收件端安装提示词。提示词里带有安装包的 SHA-256（来自 `GET /v1/project/receivers/installation`），复制给已接入的 Agent，由它获取短时链接、下载到本机并校验。成员在自己的设备上登录并绑定具体对话，运行接收端即可补收有效派单。当前 xjrckj 使用外部 Agent 执行，云端执行入口关闭。

## CI/CD 看板

打开 `/board/#/ci`。已接入 Gitea 的 Project 按当前成员的项目仓库绑定读取默认分支、保护规则和 PR 的提交状态。每页最多读取 10 个默认分支提交和 10 个 PR，按 SHA 去重查询检查结果。Gitea 没有上报状态的提交与查询失败的提交会分别标识。

如需查看构建日志、运行队列、产物摘要和部署记录，可以为每个仓库分别配置[构建机与部署机的代理](../../deploy/ci-agent/README.md)。在 Project 进程设置 `CLOISTER_CI_SOURCES_FILE` 指向只读 JSON 文件的绝对路径，服务启动时加载。示例中的仓库 ID 为字符串，取自看板 `GET /v1/project/release-sources` 的 `upstream_id`，仓库全名和 ID 必须同时匹配。

```json
[
  {
    "id": "42",
    "repo": "team/app",
    "ci": { "url": "https://build.example.org/app", "token_file": "/run/cloister/ci/app", "retry": true },
    "cd": [
      { "url": "https://deploy.example.org/app", "token_file": "/run/cloister/cd/app" }
    ]
  }
]
```

每个仓库可以绑定一个构建服务和多个部署环境，按需省略 `ci` 或 `cd`。远程使用 HTTPS，同机的回环地址支持 HTTP。令牌文件由运维单独挂载，使用至少 32 个字符的随机值，每个代理独立。使用容器时注意回环地址指向容器自身。凭据在每次访问时读取，更新绑定配置后重启 Project。

项目成员可以查看本项目仓库的构建和已开放的日志。只有项目负责人、配置开启 `retry` 且构建代理已设置重跑程序时才能重跑。重跑需要完整提交 SHA 和请求 UUID，遇到网络中断请沿用原 UUID，避免创建第二次构建。提交意图记入项目审计，队列和提交状态来自各自的服务。发版及回滚由部署侧原有的授权流程执行。

本地验收使用带有建库权限的独立测试 PostgreSQL，将 `DATABASE_URL` 指向该测试库后在仓库根目录运行 `node e2e/ci-board.ts --chrome`。

## Alcove Index 能力入口

成员在自己当前的 Alcove 对话提出需求。Index 用 `cloister` 先取白名单，再调用具体能力；不能指定请求 URL、HTTP 方法、他人身份、凭证或管理员令牌。组织总 Bot 不获得该能力。开启端从设备或当前云端主实例调用，云端把请求绑定到该成员真实的客户端消息。

| 范围 | 行为 |
| --- | --- |
| 我的项目、看板、Issue、交付差异、会话、知识、发布、CI 状态和日志 | 直接查，沿用原接口的项目及记录权限。看板每次只返回一页摘要，大结果在原界面查看。 |
| 新建项目、项目成员/角色、设置、绑定仓库；Issue 确认、分派、评论、关闭、开工、退回、重拟方案、交付评审；CI 重跑、知识评审、邀请及已登记设备审核 | 创建一条 30 分钟有效的提议，给发起者返回看板链接。本人登录并确认后才执行原接口，权限与状态均重新检查。并发确认只执行一次；结果未知时不自动重试。 |
| 独立 Issue 起草 | 专用工具 `project_issue_draft`，生成待确认 Issue，本人确认后才派发。 |
| Gitea 新建仓库、PR 合并和发布，访问令牌或一次性邀请领取，Agent 绑定、设备和组织级管理 | 引导原入口；不能让 Index 代持凭证、绕过分支保护或切换为管理员。组织级配置仍需站点管理员。 |

部署先更新 Project（含新增迁移）和 Bothost，再发布支持该能力的 Index/Daily/Cloister 插件。旧客户端和旧会话保持原行为。测试环境可用两名已批准成员核对查询隔离、重复确认、权限撤销和过期提议，再打开原有看板检查审计记录。
