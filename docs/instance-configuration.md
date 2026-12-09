# 部署到另一套 Gitea

为每个站点准备一份版本为 1 的 JSON。Project、成员 MCP 和独立 Gitea MCP 可以只读挂载同一份文件到 `/etc/cloister/instance.json`。直接运行源码时设置 `CLOISTER_INSTANCE_FILE` 为绝对路径。配置在启动时读取。可参考[另一套账号和仓库的示例](../services/gitea-mcp/test/second-instance.json)与[xjrckj 实例配置](../deploy/xjr-cloister/instance.json)。

| 配置 | 如何填写 |
| --- | --- |
| `publicOrigin` | 成员访问看板和 MCP 的 HTTPS 源，包含非默认端口。MCP 资源、OAuth 发现、确认链接和派单链接从这里生成。 |
| `projectUrl`、`accessUrl`、`gitea.apiUrl` | 从 MCP 进程可达的后端地址。Gitea 填服务根路径，代码会追加 `/api/v1`。容器部署时使用容器能访问的地址。 |
| `trustedHttpOrigins` | 后端地址默认使用 HTTPS 或回环 HTTP。若上游在受信任的容器网络或加密隧道内使用 HTTP，逐一填写允许携带凭据的源，如 `["http://project:8085"]`。 |
| `gitea.webUrl` | 用户用浏览器和本机 tea 访问 Gitea 的地址，可包含 `/gitea` 等前缀。 |
| `boardMembers` | Gitea 数字 UID 到连廊成员 ID 的映射，例如 `{"101":"member-a","110":"member-b","111":"member-c"}`。已有部署可以继续用 `CLOISTER_WEB_GITEA_MEMBERS_FILE`。成员审批策略独立生效。 |
| `gitea.humans` | 允许以真人身份操作 Git 的成员，逐项填写连廊成员 ID、Gitea 登录名和数字 UID。拥有看板账号的成员可只使用看板和派单。仅在明确准许站点管理员用本人 OAuth 授权时设置 `allowAdminOAuth: true`。 |
| `gitea.readerIds`、`reviewer`、`ci`、`projectReader` | 读取身份的 UID 列表、审查和 CI 账号的登录名与 UID。启用 Project 的 Gitea 只读集成时配置 `projectReader` 并提供该账号的只读凭据。 |
| `gitea.repositories` | 新实例填写仓库全名、仓库 ID、所有者 UID 和可写的连廊成员 `writers`。配置此列表后以该目录为准。空列表拒绝所有仓库，即使旧授权表里有记录。 |
| `gitea.botRepositories` | 为指定仓库启用审查评论 `review` 或特定 CI 状态名 `ciContext`。目录项也要匹配仓库和所有者 ID。 |
| `receiver` | 提供桌面自动更新时，填写发布仓库 `repo` 及 Ed25519 验签公钥 `publicKey`。客户端安装包只携带本站公开地址和更新信任信息。 |

1. 在自己的 Gitea 注册看板 OAuth 应用，回调填 `<publicOrigin>/v1/project/web/gitea/callback`。设置 `CLOISTER_WEB_LOGIN_PROVIDER=gitea`，用 `CLOISTER_WEB_GITEA_CLIENT_ID_FILE` 和 `CLOISTER_WEB_GITEA_CLIENT_SECRET_FILE` 提供应用凭据。独立 Gitea MCP 有自己的 OAuth 应用和状态存储，见[该服务说明](../services/gitea-mcp/README.md)。
2. 在 Gitea 分配实际仓库权限，在连廊将仓库绑定到项目，并为需要 Git 工具的项目负责人配置 `CLOISTER_MCP_FORGE_GRANTS_FILE` 中的只读委派。成员 MCP 在每次请求时核对项目角色、委派和仓库。写操作返回 `pending_user_write`，由成员本机已登录的 tea 以本人身份提交。[Git 委派和 MCP 部署](../services/cloister-mcp/README.md)
3. 新站点优先用通用镜像和只读挂载。成员 MCP 的 [Compose 文件](../services/cloister-mcp/compose.yaml) 也会按本站资源地址执行健康检查。各站点独立提供数据库、OAuth 密钥、PAT 和签名私钥。实例 JSON 只存非机密配置。
4. 发布本站桌面收件端时执行 `python3 deploy/xjr-cloister/package-receivers.py --instance-file /etc/cloister/instance.json cloister-agent-clients.tar.gz`，并使用与配置公钥配对的签名密钥发布。填好本站 MCP 地址、收件包与验签配置后，看板才提供让 Agent 自动下载的安装说明。只配置普通包时，已授权的下载 API 仍可用。现有绑定按原站点更新。[桌面收件端说明](../services/agent-inbox/README.md)

成员 MCP 和独立 Gitea MCP 在首次使用时分别将自己的状态库绑定到本站看板源和 Gitea 网页地址。新站点使用独立的状态目录、OAuth 应用和密钥。移动同一套部署时可保留原站点地址和状态目录，内部路由可单独调整。变更对外域名或 Gitea 公开路径时，使用新状态目录并让成员重新授权。

Project 同步 PR 评论和审查时，先按 Gitea 数字 UID 查找作者，再核对登录名和当前项目成员资格。`gitea.humans` 为已配置的真人提供登录名。仅在看板 UID 映射中的成员也可被认领，登录名取自 `GITEA_USER_MAP` 或与成员 ID 同名的 Gitea 账号。Project 排除实例的服务账号；看板映射不授予 MCP 写权限。有实例配置时，Project 只读集成使用 `projectReader` 固定读取账号的登录名和 UID。纯环境变量部署可继续使用原 `GITEA_BOT` 和 `GITEA_USER_MAP`；读取账号必须为非管理员且 UID 大于 1，提供 `GITEA_BOT_UID` 时还会校验该 UID。旧部署继续排除原机器账号的审查意见。

## xjrckj 升级

站点使用现有成员映射文件、现有 Gitea 权限库、原收件端签名公钥和发布来源。站点配置保留原有真人、CI、审查和 Project 只读账号。仓库目录字段在该站点省略，以沿用已安装的仓库委派。WireGuard、备用 SSH 和代理地址仍由站点维护。首次发布此改动前，先从已审查的版本运行[受信更新器安装流程](../deploy/xjr-cloister/update/README.md)，以便站点构建启用指定的实例配置并在客户端包中生成公开的实例信息。

## 验收

[双域名真实 Gitea 验收](../e2e/instance-forge/README.md)会启动隔离的 Gitea、Project、PostgreSQL、浏览器和 TLS 网关，可复跑登录、派单确认与 PR 写入。成员 MCP 的[隔离验收](../services/cloister-mcp/acceptance/README.md)另覆盖多成员、授权撤销和仓库权限边界。
