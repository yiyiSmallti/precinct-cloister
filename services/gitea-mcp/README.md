# Gitea MCP

服务和本地客户端都从 `CLOISTER_INSTANCE_FILE` 读取实例配置，未设置时读取 `/etc/cloister/instance.json`。每个进程在启动时固定一个实例。源码中的 xjr 配置位于 `deploy/xjr-cloister/instance.json`。

在仓库根目录安装本机 SDK 和桥接器依赖，使用 Node.js 24 或更高版本。

```sh
export CLOISTER_INSTANCE_FILE="$PWD/deploy/xjr-cloister/instance.json"
sh services/gitea-mcp/install.sh
```

从仓库根目录打包独立 Mac 客户端时，同时复制安装脚本和锁定的依赖清单。例如在当前用户的目录安装，然后用第二站点的配置和登录名启动。

```sh
src="$PWD/services/gitea-mcp"
dest="$HOME/.local/share/precinct-gitea-mcp"
mkdir -p "$dest/npm"
cp "$src/instance.mjs" "$src/site-fingerprint.mjs" "$src/client.mjs" "$src/keychain-profile.mjs" "$src/keychain-client.mjs" "$src/install.sh" "$dest/"
cp "$src/npm/package.json" "$src/npm/package-lock.json" "$dest/npm/"
export CLOISTER_INSTANCE_FILE="/absolute/path/to/your-site/instance.json"
sh "$dest/install.sh"
node "$dest/keychain-client.mjs" your-gitea-login whoami
```

将示例的配置路径和登录名替换为本站实际值，钥匙串条目命名见下文。配置 stdio MCP 客户端时，使用相同的绝对脚本路径、登录名和 `CLOISTER_INSTANCE_FILE`，省略 `whoami`。

独立部署服务时，给每个实例单独挂载策略与 OAuth 数据库、OAuth 应用凭据、加密密钥和 HTTPS 回调白名单。服务默认监听 `127.0.0.1:13741`，从 `/secret` 读取 OAuth 凭据。

### 状态目录与旧库升级

服务启动和 `operator.mjs` 执行授权命令时，会在 SQLite 写事务中核对 `publicOrigin` 与 `gitea.webUrl` 的组合指纹。新库首次打开即绑定本站。更换其中任一地址（包括 Gitea 的子路径）后，必须为新站点挂载独立的状态目录；误挂已绑定库会直接启动失败，目录模式也执行同一检查。原站点可继续使用原库。仓库目录、成员列表及内部 `apiUrl` 的调整不改变站点指纹。

升级 xjr 时保留原 `state/policy.db` 和 `secret/oauth-key`，备份请使用 SQLite 在线备份，或停服后复制完整状态目录。首次启动会给含五张旧 ACL 表、已有 OAuth 授权资源与原站相符的未绑定库登记原 xjr 指纹，原授权、待处理流程和密文继续有效。其他实例须从新库开始，其 OAuth 加密密钥根据本站指纹和 32 字节原始密钥派生。

## 登录与真人操作

远程 MCP 入口为 `<publicOrigin>/gitea-mcp`。上游 Gitea OAuth 应用登记完整回调 `<publicOrigin>/gitea-mcp/oauth/callback`。浏览器通过 `gitea.webUrl` 登录，服务通过 `gitea.apiUrl` 换票和查询身份。两个地址都可带子路径，`apiUrl` 填写 Gitea 根地址，服务自行追加 `/api/v1`。官方 MCP 客户端可用 S256 PKCE 登录，已配置的 xjr 客户端可继续使用 `codex mcp login xjr-gitea`。回环客户端使用临时端口，HTTPS 回调需逐个列入 `oauth-https-redirects.json`。

网页授权的只读范围为 `read:user read:repository read:issue read:organization`。只有实际登录名和 UID 同时匹配 `gitea.humans` 的真人，明确选择“授权本人读写”后，才能获得 `read:user read:organization write:repository write:issue`。刷新保留原选择。

Gitea 站点管理员须在与实际 UID 和登录名同时匹配的条目中显式设置 `allowAdminOAuth: true`，并通过交互式 OAuth 登录。省略该字段或设为 `false` 时拒绝管理员登录。管理员选择只读授权后只能读取，管理员 PAT 一律拒绝。xjr 仅为 `rc001`（UID 1）开启这项例外。

本人读写 OAuth 可创建里程碑、Issue 和任务，发表讨论、创建分支、提交文件、开 PR 和合并指定 head。每次请求重新向 Gitea 查询实际身份，写操作还要求当前用户有 push 权限，仓库处于可写状态。合并由 Gitea 执行保护和审核检查。建组织、建私库返回 `requires_user_action`、`submitted:false` 和该实例的表单 URL，由本人提交。

## 仓库准入

配置 `gitea.repositories` 后，独立 MCP 只接受目录内的私库。每次仓库调用都用当前凭据向 Gitea 查询，核对 `fullName`、`id`、`ownerId` 和实时 pull 权限。真人写入要求当前真人映射的 `member` 在该仓库的 `writers` 中、同一 UID 已明确同意 OAuth 写入、Gitea 仍授予 push 权限。以下是 `gitea` 对象中的配置片段，允许 `member-a` 通过真人 OAuth 写入该仓库。

```json
{
  "repositories": [
    {"fullName":"owner-a/project","id":201,"ownerId":101,"writers":["member-a"]}
  ]
}
```

`writers: []` 允许通过实时读取检查的人读取该仓库，禁止真人写入。`repositories: []` 拒绝所有仓库。移出目录、同名重建或所有者 ID 变化都会使准入失效，已有 SQLite 记录不会补授权。省略 `repositories` 时沿用原有 SQLite `personal`、`delegate`、`managed_repo` 及组织成员检查。两种模式下，查看组织成员或打开该组织的建仓表单仍需要对应成员的 SQLite `delegate` 和 Gitea 组织所有者权限。

## 自动化身份

PAT 通过 `POST /gitea-mcp/login` 的 Authorization 头交换 MCP 会话。普通 PAT 可使用既有读取授权。Bot 写入还须满足以下条件。

- `ci_status` 只接受 `gitea.ci` 对应账号自己的 PAT。目标仓须在 `botRepositories` 中设置 `ciContext`，且 Bot 具有实时 pull 权限。服务核实目标仓的提交 SHA 后，使用该 Bot 的 PAT 和配置的上下文提交状态，由 Gitea 判定此次状态写入权限。
- `pr_review_comment` 只接受 `gitea.reviewer` 对应账号自己的 PAT。目标仓须显式设置 `review: true`。Bot 可以对目标仓打开的 PR 留言，也可以编辑该 PR 下自己发表的评论。

两个工具均核对登录名和 UID、仓库全名、仓库 ID 和所有者 ID，检查实时读取权限、归档和镜像状态，并使用调用者的凭据向 Gitea 提交。Bot 能力只在仓库通过上述准入后生效，真人的 `writers` 列表不授予 Bot 能力。

Mac 钥匙串桥接示例为 `node services/gitea-mcp/keychain-client.mjs <login> whoami`。账号依次取自命令行参数、`GITEA_MCP_LOGIN`、实例配置的可选字段 `gitea.keychainLogin`。三个位置均未指定时，客户端在读取钥匙串前退出。xjr 保留原默认账号 `cloister-agent` 和服务名 `Precinct Gitea MCP PAT`。其他实例使用 `Precinct Gitea MCP PAT [<publicOrigin> <gitea.webUrl>]`，其中两个地址用一个空格分隔。只有原站点两个规范地址的组合指纹匹配时才读取旧服务名。

## 本地验收

从仓库根目录运行。两套配置分别启动独立的 Node 进程，Gitea 上游使用进程内测试响应，OAuth 使用本地 HTTP 和临时 SQLite。

```sh
node services/gitea-mcp/state-acceptance.mjs || exit 1
node services/gitea-mcp/keychain-acceptance.mjs || exit 1
for profile in deploy/xjr-cloister/instance.json services/gitea-mcp/test/second-instance.json; do
  export CLOISTER_INSTANCE_FILE="$PWD/$profile"
  node services/gitea-mcp/acceptance.mjs && node services/gitea-mcp/oauth-acceptance.mjs || exit 1
done
```

加 `--codex` 可验证本机 Codex CLI 回环登录。真实站点的网页、普通账号和原 PAT 验收见 [OAuth 验收说明](oauth-acceptance/README.md)。
