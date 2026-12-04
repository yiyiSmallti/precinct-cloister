# 连廊 MCP

远程 MCP 地址为 `https://xjrckj.com:18081/cloister-mcp`，工具在当前连廊成员的权限下运行。成员最简单的接入方式是打开看板的“接入 Agent”，复制对应 Agent 的提示词发给它。也可以手动连接，Codex 的命令如下。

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

MCP 授权与原生看板会话绑定。退出对应看板会话、组织成员退出、成员访问被撤销或项目权限变化，都会影响后续工具调用。机构需要远端 HTTPS 回调时，运维把允许的完整回调 URI 配置在本服务的 `/secret/oauth-https-redirects.json`，再重启服务。

## xjrckj 部署

独立服务 `xjr-cloister-mcp` 使用专用操作系统用户，在 `127.0.0.1:13742` 提供 Streamable HTTP。Nginx 的 Cloister 片段转发 MCP 及其授权元数据，请求日志不记录 OAuth 查询。服务的数据库在 `/srv/cloister/mcp/state/`；加密密钥和显式委派在 `/srv/cloister/mcp/secret/`，只读挂载。运维备份需要一起保管状态和对应密钥。Gitea MCP 的令牌不能用于该资源。

从仓库根目录运行以下打包命令。部署目录、专用系统用户、32 字节原始加密密钥及绑定目录需已由运维建立。

```sh
tar -czf - services/cloister-mcp/Dockerfile services/cloister-mcp/compose.yaml \
  services/cloister-mcp/server.mjs services/cloister-mcp/dispatch.mjs services/cloister-mcp/project.mjs \
  services/cloister-mcp/auth.mjs services/cloister-mcp/auth-board.mjs \
  services/cloister-mcp/directory.mjs services/cloister-mcp/forge.mjs services/cloister-mcp/forge-connector.mjs \
  services/cloister-mcp/npm/package*.json services/gitea-mcp/oauth-store.mjs |
  ssh xjr 'sudo -n /srv/cloister/mcp/deploy.sh'
```

验收使用 `acceptance/` 里的真实客户端，核对登录、组织成员映射、可见项目和发布记录。生产部署还需同时使用本版 Access 和 Project，以支持原生登录回跳、会话到期时间和组织目录权限。

### 派到成员的 Agent 对话

在看板的 **接入 Agent** 下载桌面收件端（页面上也有让 Agent 代为安装的提示词），用自己的成员身份登录并绑定一个明确的 Codex 或其他支持的会话。远程 MCP 连接提供工具，常驻在成员设备上的接收端负责唤起对话。四个派单工具分别是 `cloister_inbox`、`cloister_delivery_ack`、`cloister_task_claim` 和 `cloister_task_report`。接收端通过私有的安装凭据绑定 receiver ID，重新登录后可以继续该端未完的投递。

受理人在对话中打开同源确认卡，再选择“开始处理”或“暂不开始”。领取端无法通过 MCP 代替本人批准。确认后的执行继续使用用户在原宿主为该会话设置的权限。
