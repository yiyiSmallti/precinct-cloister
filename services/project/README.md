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
| 网页看板 | 设 `CLOISTER_WEB_BOARD_URL`（本服务的对外地址）后，`/board/` 提供浏览器里的看板，`CLOISTER_ACCESS_PUBLIC_URL` 指向 access 的对外地址（同域部署可不设）。成员用企微登录：从本域的 `/v1/project/web/login` 开始（在本域 Cookie 里放一个随机数，只把它的哈希交给 access），access 完成企微授权后只给有已获批设备的成员一张 60 秒、一次性的票据，`GET /v1/project/web/session?ticket=` 在带着同一随机数的浏览器里换成本域的 HttpOnly、SameSite=Lax 会话 Cookie（12 小时，库里只存哈希）。会话在所有项目接口上等同 org_token；浏览器发起的修改须带 `X-Cloister-Web: 1`。`GET /v1/project/web/me` 返回当前成员，`POST /v1/project/web/logout` 退出。成员离开组织或没有已获批设备时会话随即失效，吊销最后一台设备会永久吊销会话；不设 `CLOISTER_WEB_BOARD_URL` 时不接受会话 Cookie。入口需把 `/board` 和 `/v1/project/web/*` 也路由到 project。 |
| Gitea | 设置 `GITEA_URL`、`GITEA_BOT`、`GITEA_ADMIN_USER`、`GITEA_CLIENT_ID`、`GITEA_CLIENT_SECRET`、`GITEA_TOKEN_KEY`（32 字节，base64）、`CLOISTER_BIZ_PUBLIC_KEY` 和 `CLOISTER_PROJECT_PUBLIC_URL`。注册的 OAuth 回调为 `/v1/project/gitea/oauth/callback`。管理员用 org_token 调用 `POST /v1/project/gitea/oauth/start` 后打开返回的授权 URL。项目负责人用 `POST /v1/projects/:project/repos` 绑定 `{owner,repo,reviewer?}`。 |

待定文件按 Issue、派工代次、Ticket、Assignment、云任务、运行编号和交付轮次关联。Worker 提交的文件名仅用于描述交付内容。服务读取 Dovetail 的订阅和 Ticket 变更，并在归档成功后开放评审。云端报告携带来源任务的事件编号，文件评审读取当次 ready 固化的内容。撤回和改派会停止旧任务，退回修改保留当前 Ticket。项目的命令与状态一起落库，服务重启后从未发送的命令及各用户的变更游标继续。

文件流转验收运行 `npm run e2e:c9`，测试会在 `DATABASE_URL` 所指 Postgres 创建临时数据库。代码评审验收入口为 `e2e/c10/run.sh`，使用独立的 Compose 项目。
