# xjr Gitea MCP

将远程 MCP 地址配置为 `https://xjrckj.com:18081/gitea-mcp`。官方 MCP 客户端可使用带 S256 PKCE 的浏览器 OAuth，Codex 可用 `codex mcp login xjr-gitea` 登录。回环客户端使用临时端口；HTTPS 回调需列入 `/secret/oauth-https-redirects.json` 的完整 URI 数组。

上游 OAuth 回调固定为 `https://xjrckj.com:18081/gitea-mcp/oauth/callback`。网页授权提供两个选择。只读使用 `read:user read:repository read:issue read:organization`。选择“授权本人读写”使用 `read:user read:organization write:repository write:issue`，仅在 UID 1 且登录名为 rc001 的真实 Gitea 账号完成登录后签发。下游 grant 加密保存该选择，刷新保持原选择。历史授权及 PAT 不会升级。服务不请求站点管理 scope。

## 真人操作

本人读写 OAuth 可直接创建里程碑、Issue 和任务，发表讨论、创建分支、提交文件、开 PR 和合并指定 head。MCP 使用该用户的实际 OAuth Bearer 访问 Gitea。仓库必须匹配已授权的仓库和所有者 ID，且已登录账户有 push 权限；合并遵循 Gitea 的保护和审核检查，不强制合并。成功结果返回 Gitea 实际 Issue、评论、PR 编号或提交 SHA。已登录的 Gitea Web 和用户自己的官方 tea CLI 也可直接操作。

建组织、建私库返回 `requires_user_action`、`submitted:false` 和 Gitea 表单 URL，须本人完成。其他团队/站点管理、正式发布使用本人的 Gitea Web 或对应 tea 命令。站点管理员 PAT 不作为 MCP 凭据。

## 自动化身份

PAT 通过 TLS 的 `POST /gitea-mcp/login` 在 Authorization 头交换 MCP 会话。普通 PAT 会话只注册读取工具。Mac 上的只读桥接示例为 `node keychain-client.mjs cloister-agent whoami`。六个已知 Bot 的 UID 为 2、3、4、13、20、24。

仅在明确授权的私库 `rc001/gxqt-fdyworkbench`（仓库 ID 2，所有者 ID 1）开放以下两项例外。调用人须持对应 Bot 自己的 PAT。MCP 不保管这些 Bot 的 PAT。

- UID 2、workbench-ci 的 `ci_status` 只能针对仓库中的提交 SHA 写固定的 `workbench/ci` 状态，状态来源为真实 CI 运行。
- UID 3、`codex` 的 `pr_review_comment` 只能对打开的 PR 发表评论。更新已有评论需同时匹配该 PR 和 Bot 作者 UID。开放 PR 中可用 `@codex` 或 `@codex review` 请求复审。

仓库权限和 PAT 签发独立管理。MCP 容器只挂载本站 OAuth 应用 ID、secret、加密 key 和 HTTPS 回调白名单。服务不挂载管理员建用户、组织 provisioner 或连廊设备凭据。源码和状态分别位于服务器 `/srv/gitea-mcp/app` 和 `/srv/gitea-mcp/state`。连廊成员通过独立的 `/cloister-mcp` 入口登录。

在本目录运行 `node oauth-acceptance.mjs --codex` 验证 OAuth，运行 `node acceptance.mjs` 验证工具权限。
