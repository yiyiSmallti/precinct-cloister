# 连接自己的 Gitea、配置成员和仓库权限

本页说明怎样把组织服务端接到自己的 Gitea：成员的 Gitea 账号怎么来、看板怎么用 Gitea 登录、项目怎么绑定仓库，以及成员 MCP、独立 Gitea MCP 用的实例配置。部署本身见[单机部署](../deploy/compose/README.md)。

## 成员和 Gitea 账号怎么对上

主路径是**数据库映射 + 自动开户**：配了 Gitea 管理员令牌（`GITEA_ADMIN_TOKEN`）并打开 `CLOISTER_WECOM_AUTO_PROVISION=true` 后，成员加入组织时服务端自动给他开一个 Gitea 账号，把「Gitea UID ↔ 成员」记在数据库里。看板的 Gitea 登录、项目里认领 PR 作者、给成员设备发 Gitea 令牌，都按这份映射找人。开户失败不影响加入，后台会退避重试。

静态 JSON（`CLOISTER_WEB_GITEA_MEMBERS` / `CLOISTER_WEB_GITEA_MEMBERS_FILE`，或实例配置里的 `boardMembers`）只做**覆盖**：成员已有 Gitea 账号、不想自动开户，或要纠正某个映射时才写。同一个 UID 或同一个成员两边都有时，以静态 JSON 为准。没有要覆盖的就填 `{}`。

## 第一次接入

1. 在 Gitea 准备：
   - 站点管理员的访问令牌 → `GITEA_ADMIN_TOKEN`（开户、给设备发令牌用），权限范围要有 `write:admin`；要连廊按项目给仓库写权限（第 4 步），还要 `write:repository`。
   - 一个给项目服务读仓库的普通账号（不能是管理员，UID 大于 1）及其个人访问令牌 → `GITEA_BOT`、`GITEA_READONLY_PAT`。
   - 加密已存令牌的密钥：`openssl rand -base64 32` → `GITEA_TOKEN_KEY`。
2. 按下面的表注册 OAuth 应用。
3. 填 `deploy/compose/.env` 的 Gitea 一节：`GITEA_URL`、`GITEA_PUBLIC_URL` 以及上面几项；要用 Gitea 登录看板，再把 `CLOISTER_WEB_LOGIN_PROVIDER` 改成 `gitea`。`docker compose up -d` 生效。
4. 在看板里把仓库绑定到项目（项目负责人操作，或 `POST /v1/projects/:project/repos`）。成员的仓库写权限缺省由人在 Gitea 里给、成员离开后由人收回；要连廊代管，设 `CLOISTER_GITEA_GRANT_PROJECT_WRITE=true`：项目成员自动得到项目已绑定仓库的写权限，退出组织、设备全部被撤销或离开项目时收回，人在 Gitea 里原本给过的权限连廊不碰（[access 的说明](../services/access/README.md)）。站点自己另有写限制的（例如定制 Gitea 的 `XJR_HUMAN_WRITE_UIDS` 名单），成员还要由人加进去，开关管不到。
5. 用到实例配置（成员 MCP、独立 Gitea MCP、仓库目录）时，用 `scripts/gitea-lookup` 查要填的数字 ID，见下文。

## 站点前置条件：成员要能写 Gitea

连廊给成员的设备发 Gitea 凭据，但能不能写由 Gitea 决定。下面几条是站点自己的设置，连廊不改，成员推送失败时先对照：

- **账号本身能写。** 有的站点改过 Gitea，只让名单里的账号做写操作。例如 xjrckj 的 Gitea 带「真人写操作」补丁，名单在 `app.ini` 的 `[service] XJR_HUMAN_WRITE_UIDS`（数字 UID，逗号分隔）。名单外的账号做任何写操作都是 403 `Site policy: read-only identity`：推送，也包括在自己名下建、删访问令牌，所以连廊给设备签令牌也会失败（连廊回 403 `forge_write_denied`，写明账号和 UID）。连廊开的账号、成员绑定的自己原有的账号要推送，都要由站点管理员把它的 UID 加进名单，改完重启 Gitea。UID 在 Gitea 网页的账号页，或用 `scripts/gitea-lookup` 查。
- **对仓库有写权限。** 缺省由人在 Gitea 里给（把成员加为协作者或加进有写权限的团队），成员离开后也由人收回；站点打开 `CLOISTER_GITEA_GRANT_PROJECT_WRITE=true` 后由连廊按项目成员给和收回（见第 4 步）。
- **管理员令牌的权限范围。** `GITEA_ADMIN_TOKEN` 要有 `write:admin` 才能开户；打开上面的开关还要 `write:repository`，否则加协作者会被拒。

## 要注册的 OAuth 应用

在 Gitea「站点管理 → 应用」或某个管理账号的「设置 → 应用 → OAuth2 应用」里注册。`<入口>` 是 `CLOISTER_PUBLIC_URL`（实例配置里的 `publicOrigin`）。

| 应用 | 什么时候要 | 回调地址 | 填到哪里 |
| --- | --- | --- | --- |
| 看板登录 | 成员用 Gitea 账号登录网页看板（`CLOISTER_WEB_LOGIN_PROVIDER=gitea`）；成员在 Alcove 里绑定自己已有的 Gitea 账号也用它 | `<入口>/v1/project/web/gitea/callback` | `CLOISTER_WEB_GITEA_CLIENT_ID`、`CLOISTER_WEB_GITEA_CLIENT_SECRET`（也可以用同名加 `_FILE` 指向文件），project 和 access 都要 |
| 独立 Gitea MCP | 部署了 `services/gitea-mcp`，让成员的 Agent 以本人身份读写 Gitea | `<入口>/gitea-mcp/oauth/callback` | 该服务 `/secret` 目录下的 `oauth-client-id`、`oauth-client-secret`，见[它的说明](../services/gitea-mcp/README.md) |

不需要另注册的：

- 成员 MCP（`services/cloister-mcp`）走看板的登录，没有自己的 Gitea 应用。
- 成员设备的 Gitea 账号绑定：access 复用看板登录那个应用，看板回调把绑定流程的 state（`gfb_` 开头）转给 access，所以不用在 Gitea 里再登记回调；只要把看板应用的 client id 和 secret 也交给 access（同名变量，或 `CLOISTER_GITEA_OAUTH_CLIENT_ID/_SECRET`）。没开看板 Gitea 登录的站点也一样注册这个应用，回调照填，看板只转交绑定。
- 连廊给成员开的账号，设备令牌由 access 用该账号的密码签发，不走 OAuth；连廊不重设任何人的密码，也不按登录名认领已有账号（[access 的说明](../services/access/README.md)）。
- 旧版本的「代码集成」应用（回调 `/v1/project/gitea/oauth/callback`）已经不用了，现在这两个接口只会提示要在 Gitea 网页里由本人操作。

## Gitea 地址的 8 个设置

一套 Gitea 通常只有两个地址：服务端访问的（可以是内网）和成员浏览器访问的（可以带 `/gitea` 这样的路径）。**推荐只填 `GITEA_URL` 和 `GITEA_PUBLIC_URL` 两项**：单机部署的 compose 会把它们交给 access 和 project，其余几项按下表的缺省顺序自动取到。用实例配置时，`gitea.apiUrl`、`gitea.webUrl` 填同样的两个值。只有某个服务要走不同的路由时，才单独设别的项。

| 设置 | 谁读 | 用途 | 不设时取 |
| --- | --- | --- | --- |
| `GITEA_URL` | project；access 兜底 | 服务端调 Gitea API（项目只读集成、同步 PR 和评审）。设了它就打开项目的 Gitea 集成，同时必须配 `GITEA_BOT`、`GITEA_READONLY_PAT`、`GITEA_TOKEN_KEY` | 实例配置的 `gitea.apiUrl` |
| `GITEA_PUBLIC_URL` | project；access 兜底 | 给浏览器的 Gitea 地址：项目「接入仓库」里的地址、交付里的链接 | 实例配置的 `gitea.webUrl` |
| `CLOISTER_WEB_GITEA_URL` | project（看板 Gitea 登录）；access 兜底 | 看板登录时浏览器跳去授权的地址 | 实例配置的 `gitea.webUrl` |
| `CLOISTER_WEB_GITEA_API_URL` | project（看板 Gitea 登录、登录时开户）；access 兜底 | 看板登录时服务端换令牌、查身份 | `gitea.apiUrl`，再取 `CLOISTER_WEB_GITEA_URL` |
| `CLOISTER_GITEA_ADMIN_URL` | access | 开户、给设备发令牌时调的 API | `CLOISTER_WEB_GITEA_API_URL`，再取 `GITEA_URL` |
| `CLOISTER_GITEA_PUBLIC_URL` | access | 发给成员设备的 git 地址 | `CLOISTER_WEB_GITEA_URL`、`GITEA_PUBLIC_URL`，最后取上一项 |
| `gitea.apiUrl` | 实例配置：project、成员 MCP、独立 Gitea MCP | 服务端调 Gitea API，填根地址，代码自己加 `/api/v1` | — |
| `gitea.webUrl` | 实例配置：同上 | 浏览器和本机 tea 访问 Gitea 的地址；两个 MCP 的状态库按它和 `publicOrigin` 绑定本站 | — |

## 查 UID 和仓库 ID：scripts/gitea-lookup

实例配置和协作者设置要填 Gitea 的数字 ID。仓库根目录下的 `scripts/gitea-lookup`（需要 `sh` 和 `curl`）：

```sh
GITEA_URL=https://git.example.com scripts/gitea-lookup user member-a     # uid=…
GITEA_URL=https://git.example.com scripts/gitea-lookup repo team/app     # id=…  owner_uid=…
```

私有仓库或对匿名隐藏的用户，再设 `GITEA_TOKEN`（任意能读到它的令牌），令牌经标准输入交给 curl，不出现在命令行里。

## 实例配置（成员 MCP、独立 Gitea MCP、仓库目录）

为每个站点准备一份版本为 1 的 JSON。Project、成员 MCP 和独立 Gitea MCP 可以只读挂载同一份文件到 `/etc/cloister/instance.json`。直接运行源码时设置 `CLOISTER_INSTANCE_FILE` 为绝对路径。配置在启动时读取。可参考[另一套账号和仓库的示例](../services/gitea-mcp/test/second-instance.json)。

| 配置 | 如何填写 |
| --- | --- |
| `publicOrigin` | 成员访问看板和 MCP 的 HTTPS 源，包含非默认端口。MCP 资源、OAuth 发现、确认链接和派单链接从这里生成。 |
| `projectUrl`、`accessUrl`、`gitea.apiUrl` | 从 MCP 进程可达的后端地址。Gitea 填服务根路径，代码会追加 `/api/v1`。容器部署时使用容器能访问的地址。 |
| `trustedHttpOrigins` | 后端地址默认使用 HTTPS 或回环 HTTP。若上游在受信任的容器网络或加密隧道内使用 HTTP，逐一填写允许携带凭据的源，如 `["http://project:8085"]`。 |
| `gitea.webUrl` | 用户用浏览器和本机 tea 访问 Gitea 的地址，可包含 `/gitea` 等前缀。 |
| `boardMembers` | Gitea 数字 UID 到成员 ID 的静态覆盖，例如 `{"101":"member-a","110":"member-b"}`。和 `CLOISTER_WEB_GITEA_MEMBERS_FILE` 作用相同，只在要覆盖数据库映射时写。成员审批策略独立生效。 |
| `gitea.humans` | 允许以真人身份操作 Git 的成员，逐项填写成员 ID、Gitea 登录名和数字 UID。拥有看板账号的成员可只使用看板和派单。仅在明确准许站点管理员用本人 OAuth 授权时设置 `allowAdminOAuth: true`。 |
| `gitea.readerIds`、`reviewer`、`ci`、`projectReader` | 读取身份的 UID 列表、审查和 CI 账号的登录名与 UID。启用 Project 的 Gitea 只读集成时配置 `projectReader` 并提供该账号的只读凭据。 |
| `gitea.repositories` | 新实例填写仓库全名、仓库 ID、所有者 UID 和可写的成员 `writers`（ID 用 `scripts/gitea-lookup repo` 查）。配置此列表后以该目录为准。空列表拒绝所有仓库，即使旧授权表里有记录。 |
| `gitea.botRepositories` | 为指定仓库启用审查评论 `review` 或特定 CI 状态名 `ciContext`。目录项也要匹配仓库和所有者 ID。 |
| `receiver` | 提供桌面自动更新时，填写发布仓库 `repo` 及 Ed25519 验签公钥 `publicKey`。客户端安装包只携带本站公开地址和更新信任信息。 |

1. 在 Gitea 分配实际仓库权限，在看板将仓库绑定到项目，并为需要 Git 工具的项目负责人配置 `CLOISTER_MCP_FORGE_GRANTS_FILE` 中的只读委派。成员 MCP 在每次请求时核对项目角色、委派和仓库。写操作返回 `pending_user_write`，由成员本机已登录的 tea 以本人身份提交。[Git 委派和 MCP 部署](../services/cloister-mcp/README.md)
2. 新站点优先用通用镜像和只读挂载。成员 MCP 的 [Compose 文件](../services/cloister-mcp/compose.yaml) 也会按本站资源地址执行健康检查。各站点独立提供数据库、OAuth 密钥、PAT 和签名私钥。实例 JSON 只存非机密配置。
3. 发布本站桌面收件端时执行 `python3 deploy/xjr-cloister/package-receivers.py --instance-file /etc/cloister/instance.json cloister-agent-clients.tar.gz`，并使用与配置公钥配对的签名密钥发布。填好本站 MCP 地址、收件包与验签配置后，看板才提供让 Agent 自动下载的安装说明。只配置普通包时，已授权的下载 API 仍可用。现有绑定按原站点更新。[桌面收件端说明](../services/agent-inbox/README.md)

成员 MCP 和独立 Gitea MCP 在首次使用时分别将自己的状态库绑定到本站看板源和 Gitea 网页地址。新站点使用独立的状态目录、OAuth 应用和密钥。移动同一套部署时可保留原站点地址和状态目录，内部路由可单独调整。变更对外域名或 Gitea 公开路径时，使用新状态目录并让成员重新授权。

Project 同步 PR 评论和审查时，先按 Gitea 数字 UID 查找作者，再核对登录名和当前项目成员资格。`gitea.humans` 为已配置的真人提供登录名。仅在看板 UID 映射中的成员也可被认领，登录名取自 `GITEA_USER_MAP` 或与成员 ID 同名的 Gitea 账号。Project 排除实例的服务账号；看板映射不授予 MCP 写权限。有实例配置时，Project 只读集成使用 `projectReader` 固定读取账号的登录名和 UID。纯环境变量部署可继续使用原 `GITEA_BOT` 和 `GITEA_USER_MAP`；读取账号必须为非管理员且 UID 大于 1，提供 `GITEA_BOT_UID` 时还会校验该 UID。旧部署继续排除原机器账号的审查意见。

## 验收

[双域名真实 Gitea 验收](../e2e/instance-forge/README.md)会启动隔离的 Gitea、Project、PostgreSQL、浏览器和 TLS 网关，可复跑登录、派单确认与 PR 写入。成员 MCP 的[隔离验收](../services/cloister-mcp/acceptance/README.md)另覆盖多成员、授权撤销和仓库权限边界。
