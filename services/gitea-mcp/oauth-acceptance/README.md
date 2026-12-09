# Gitea MCP 网页 OAuth 验收

需要 Node.js 24 和当前 Mac 登录钥匙串。请设置 `CLOISTER_INSTANCE_FILE` 为本站配置文件的绝对路径。脚本将 MCP 请求限定在 `publicOrigin`，将密码表单限定在 `gitea.webUrl` 的登录路径。xjr 的普通账号 `cloister-agent` 的网页密码位于 `Precinct Gitea account`，已有 PAT 位于 `Precinct Gitea MCP PAT`。其他站点通过 `gitea.keychainLogin` 指定默认普通账号，也可通过 `GITEA_MCP_LOGIN` 覆盖，并在上述两个服务名后追加 ` [<publicOrigin> <gitea.webUrl>]`。旧 stdio 桥接器使用它原有的 `../npm` 依赖。

```sh
npm ci --ignore-scripts
npm run check
```

**收到上线通知后**，从本目录运行以下命令。省略 `--live` 时只显示用法。

```sh
npm run accept -- --live
```

如果 Gitea 原生登录入口仍会记录 OAuth 查询串，可运行 `npm run accept -- --live --skip-web-login`，仅验证匿名挑战、登录前拒绝和旧 PAT。该模式不会跟随真实授权请求进入 Gitea。完整验收仍使用上面的命令。

1. 向公网 `/gitea-mcp` 发送匿名 `initialize`，要求返回带 `resource_metadata` 的 HTTP `401`，没有 MCP 会话头。读取公开元数据并核对资源和签发者。
2. 使用真实 MCP TypeScript SDK 的 `StreamableHTTPClientTransport` 和内存 `OAuthClientProvider` 注册公有客户端，使用 OAuth 授权码和 PKCE S256。解析服务提供的第一确认页，核对可见的客户端名称、完整回调、`mcp` 范围，再提交实际的拒绝按钮。要求回到本机并返回 `access_denied`，没有授权码。拒绝路径若试图跳到 Gitea，会在发出网络请求前失败。该路径不读取网页密码，也不调用 SDK 换票。拒绝后的浏览上下文访问 MCP 仍须返回 `401`。
3. 使用独立的公有客户端、回调和 Cookie jar 重走流程。同意第一确认页后，按 Gitea 实际登录表单填写来自钥匙串的普通账号密码。若 Gitea 展示原生应用授权，则按实际表单操作。若 MCP 回调后展示账号确认，也核对账号并按实际按钮操作。验证回调 state 和签发者，交给 SDK 换票，再运行 `initialize`、`tools/list` 和 `whoami`。
4. 通过真实 SDK stdio 客户端启动旧 `keychain-client.mjs`，同样运行三项 MCP 操作，核对两条认证路径返回同一个数值 Gitea 账号。

回调只绑定 `127.0.0.1` 的临时端口。浏览 Cookie、授权参数和凭据在进程内存处理，脚本输出仅包含验收步骤、状态、工具数和公开账号名。程序解析服务返回的 HTML 和原生表单，不读取现有浏览器会话。线上运行只使用正常 OAuth 和 PAT 流程，以及只读 MCP 工具。正常登录流程可能建立公有客户端注册、网页登录和授权记录。
