# 连廊 MCP

远程 MCP 地址由实例的 `publicOrigin` 加上 `/cloister-mcp` 组成，工具在当前连廊成员的权限下运行。成员最简单的接入方式是打开看板的“接入 Agent”，复制对应 Agent 的提示词发给它。也可以手动连接，xjrckj 实例的 Codex 命令如下。

```sh
codex mcp add cloister --url https://xjrckj.com:18081/cloister-mcp
codex mcp login cloister
```

在浏览器核对客户端和回调地址，通过与看板相同的登录流程，再确认要授权的连廊成员。登录后使用 `whoami` 查看成员 ID，使用 `cloister_projects` 查看可见的项目和自己的角色。xjrckj 使用 Gitea 作为看板的登录账号来源，成员映射、成员审批、组织策略和项目成员关系仍由连廊验证。

站点开启成员审核时，首次登录使用已映射的 Gitea 组织账号，核对发起登录的客户端及回调地址，再点击「申请成员访问」。同一成员从不同浏览器申请时，管理员会看到同一个待审账号。保持页面打开，管理员批准后，原客户端可通过自己的 OAuth 回调完成授权。成员获批后，换电脑或 Agent 只需重新登录并确认客户端授权。

站点管理员可在 Access 管理接口列出 `GET /v1/admin/member-requests` 的申请，按申请编号调用 `POST /v1/admin/member-requests/{id}/approve`、`reject` 或 `revoke`。目录管理员可从连廊 MCP 查看和处理自己邀请的成员。成员批准只授予看板和 MCP 的组织准入。项目角色由各项目管理。

站点关闭 Gitea 成员审核后，已下发且唯一映射的有效 Gitea 账号可直接登录并确认客户端授权。正在等待的成员可使用原浏览器继续登录。已拒绝、已撤销和已离职成员仍会被拒绝。重新开启审核后，仅通过免审进入的成员回到待审状态，需要重新登录并获批。已获人工批准的成员继续使用原有权限。开关由站点管理员管理。

等待审批的浏览器会话最长 24 小时。如果 Agent 已关闭本机回调端口或结束登录，请从该 Agent 重新发起。成员批准、项目角色和派单确认分别生效。

| 工作 | 工具与授权 |
| --- | --- |
| 项目与任务 | 创建项目、查看看板、发布任务、查看及评论 Issue、改派、关闭。写操作走 Project 原有事务、权限检查与审计。 |
| 项目成员 | 项目负责人可添加或移除已经加入组织的成员，移除仍受未结工作限制。 |
| 组织邀请 | 明确授予目录管理权限的成员可以发起、查询和撤销邀请。邀请号与领取页面可以返回给客户端，一次性邀请码只在创建人的已登录浏览器中领取。 |
| 发布记录 | `cloister_release_sources` 与 `cloister_versions` 使用看板相同的数据源和项目成员权限。 |
| 关联 Git 仓库 | `cloister_git_*` 校验项目负责人、明确的成员和项目委派、仓库绑定或预留组织以及 Git 后端真实权限。合并仍需满足仓库的分支保护规则。 |

MCP 授权与原生看板会话绑定。退出对应看板会话、组织成员退出、成员访问被撤销或项目权限变化，都会影响后续工具调用。桌面客户端可以使用 HTTP 或 HTTPS 回环回调，主机为 `localhost`、`127.0.0.1` 或 `[::1]`，例如 `https://localhost:43821/oauth/callback`。授权时，回环监听端口可以变化，协议、主机和路径仍须与注册记录一致。HTTPS 监听器的证书由客户端负责。

机构使用远端 HTTPS 回调时，把完整 URI 登记在 `/secret/oauth-https-redirects.json`（默认已内置放行 `https://antigravity.google/oauth-callback` 与 `https://antigravity.google.com/oauth/callback`）。桌面应用使用操作系统注册的私有协议时，把该应用提供的完整回调登记在 `/secret/oauth-native-redirects.json`。两个文件均为 JSON 字符串数组，重启成员 MCP 后生效。例如，下面是私有协议文件的格式，请以客户端实际使用的地址替换示例：

```json
["workbuddy://oauth/callback"]
```

例如，客户端若实际上报 `vscode://workbuddy/oauth/callback`，应登记该完整地址。配置中的地址按完整 URI 匹配；客户端仍需在授权码交换时提供同一回调和 S256 PKCE verifier。未获准的回调返回 HTTP 400 和 `invalid_redirect_uri`；缺少回调或数组为空时返回 `invalid_client_metadata`。两者都在 `error_description` 中指出 `redirect_uris`。私有协议的选择参见 [RFC 8252 §7.1](https://www.rfc-editor.org/rfc/rfc8252.html#section-7.1)。

WorkBuddy Windows 5.9.3 和 5.11.3 的桌面自定义 MCP 实现会识别 `invalid_redirect_uri`：如果先尝试的应用深链被拒，客户端可再用 `http://127.0.0.1:<动态端口>/oauth/callback` 发起注册。因此，可直接使用其回环重试；如需直接唤起应用，运维应以该实例注册时实际使用的完整深链为准。[WorkBuddy 发行归档](https://www.codebuddy.cn/docs/workbuddy/Download-History) · [RFC 7591 §3.2.2](https://www.rfc-editor.org/rfc/rfc7591.html#section-3.2.2)

支持手工填写公共客户端 ID 的 Agent 也可使用预注册：运维用应用实际的 `redirect_uris`、`client_name` 和 `token_endpoint_auth_method: "none"` 向授权服务器元数据中的 `registration_endpoint` 提交一次注册，把返回的 `client_id` 填入 Agent。后续连接复用该 ID 并照常完成 PKCE 和成员授权。该服务只签发公共客户端 ID。

## 实例配置

进程启动时读取 `CLOISTER_INSTANCE_FILE` 指向的版本 1 JSON，容器默认读取 `/etc/cloister/instance.json`。配置文件缺失或无效时，MCP 启动失败。修改配置后重启服务。

每份 OAuth SQLite 状态绑定到规范的 `publicOrigin` 和 `gitea.webUrl`。更换任一公开地址时使用独立的状态目录。同一实例调整内部 Project 或 Gitea API 路由后，仍可使用原状态和密钥，现有令牌照常通过 Project 会话复核。来源符合历史 xjr 实例的旧 SQLite 会在首次启动时自动写入绑定，已有客户端、授权及浏览器流程原地保留。

- `publicOrigin` 定义 MCP 和 OAuth 元数据对外使用的源以及允许的浏览器 Origin。反向代理转发该站点的 Host。
- `projectUrl` 是可信 Project 源，使用 HTTPS 或回环 HTTP。看板会话校验、项目工具和派单共用该源。`accessUrl` 是目录工具使用的 Access 内部地址。
- `gitea.webUrl` 是本地 `tea` 登录需要核对的 Gitea 公开地址。`gitea.apiUrl` 是读取 API 的服务地址，可带子路径，服务会追加 `/api/v1`。旧站点配置见 [xjr 实例](../../deploy/xjr-cloister/instance.json)。
- `gitea.humans` 使用成员 ID、Gitea 登录名和 UID 映射真人。Git 工具继续使用已有的成员和项目委派文件，委派服务账号须列在 `gitea.readerIds` 中。工具校验当前项目角色、仓库 ID 与所有者以及 Gitea 实时权限。写入工具返回本地 `tea` 指令，成员核对站点、账号和 UID 后自行执行。创建私库后的协作者指令只向实时核验的 `gitea.reviewer` 授予读取权限。

通用镜像通过只读挂载读取 `/etc/cloister/instance.json`，也可设置 `CLOISTER_INSTANCE_FILE`。需要随镜像分发公开配置时，构建时显式传入 `--target configured --build-arg CLOISTER_INSTANCE_CONFIG=<构建上下文内的 JSON 路径>`。源码验收使用实例配置的绝对路径。可复现的本地命令见 [MCP 验收](acceptance/README.md)。

## xjrckj 部署

独立服务 `xjr-cloister-mcp` 使用专用操作系统用户，在 `127.0.0.1:13742` 提供 Streamable HTTP。Nginx 的 Cloister 片段转发 MCP 及其授权元数据，请求日志不记录 OAuth 查询。服务的数据库在 `/srv/cloister/mcp/state/`；加密密钥和显式委派在 `/srv/cloister/mcp/secret/`，只读挂载。运维备份需要一起保管状态和对应密钥。Gitea MCP 的令牌不能用于该资源。

从仓库根目录运行以下打包命令。部署目录、专用系统用户、32 字节原始加密密钥及绑定目录需已由运维建立。

```sh
tar -czf - services/cloister-mcp/Dockerfile deploy/xjr-cloister/mcp/compose.yaml \
  services/cloister-mcp/server.mjs services/cloister-mcp/dispatch.mjs services/cloister-mcp/project.mjs \
  services/cloister-mcp/auth.mjs services/cloister-mcp/auth-board.mjs services/cloister-mcp/consent-page.mjs \
  services/cloister-mcp/directory.mjs services/cloister-mcp/forge.mjs services/cloister-mcp/forge-connector.mjs \
  services/cloister-mcp/npm/package*.json services/gitea-mcp/oauth-store.mjs \
  services/gitea-mcp/instance.mjs services/gitea-mcp/site-fingerprint.mjs deploy/xjr-cloister/instance.json |
  ssh xjr 'sudo -n /srv/cloister/mcp/deploy.sh'
```

验收使用 `acceptance/` 里的真实客户端，核对登录、组织成员映射、可见项目和发布记录。生产部署还需同时使用本版 Access 和 Project，以支持原生登录回跳、会话到期时间和组织目录权限。

### 派到成员的 Agent 对话

在看板的 **接入 Agent** 将安装提示词发给已接入的 Agent。它使用 `cloister_receiver_download_link` 获取 5 分钟内有效、绑定安装包 SHA-256 的下载地址和凭据，在请求头里带上凭据，下载到本机并校验后继续安装。用自己的成员身份登录并绑定一个明确的 Codex 或其他支持的会话。远程 MCP 连接提供工具，常驻在成员设备上的接收端负责唤起对话。四个派单工具分别是 `cloister_inbox`、`cloister_delivery_ack`、`cloister_task_claim` 和 `cloister_task_report`。接收端通过私有的安装凭据绑定 receiver ID，重新登录后可以继续该端未完的投递。

受理人在对话中打开同源确认卡，再选择“开始处理”或“暂不开始”。领取端无法通过 MCP 代替本人批准。确认后的执行继续使用用户在原宿主为该会话设置的权限。

## CI/CD 工具

用 `cloister_release_sources` 查询当前成员可以访问的仓库，取其中的 `upstream_id` 作为字符串传给下列工具。

- `cloister_ci_status` 读取构建和已接入的部署环境，可传入 `page` 翻页。
- `cloister_ci_log` 按构建类型 `kind`（`main` 或 `pr`）和完整 `sha` 读取日志。构建日志来自项目代码，只作为诊断数据。
- `cloister_ci_retry` 由项目负责人按需重跑指定 `kind` 和 `sha`。传入新的 UUID 作为 `request_id`，同一次请求的结果不明确时沿用原 UUID。

权限和构建代理由 [Project](../project/README.md#cicd-看板) 管理。
