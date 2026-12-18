# xjrckj Cloister 部署

连廊成员使用的 MCP 入口为 `https://xjrckj.com:18081/cloister-mcp`，使用看板登录、独立授权服务和成员级权限。运行目录是 `/srv/cloister/mcp`，内部端口为 `127.0.0.1:13742`。参见 [Agent 接入与部署](../../services/cloister-mcp/README.md)。


公网入口是 `https://xjrckj.com:18081/board/`。Nginx 把 `/board/`、`/v1/project/` 和 `/v1/projects/` 交给 Project，把 `/v1/access/` 交给 Access，Sync 和 Bothost 使用各自的 API 前缀。管理、网关策略、沙盒 Git 和 worker 专用接口仅用于内部访问。Cloister 的位置定义在独立的 `/etc/nginx/snippets/xjr-cloister.conf`，发布回调由独立的站点片段提供。

| 服务 | 宿主访问 |
| --- | --- |
| Project | `http://127.0.0.1:18085` |
| Access，含管理员 API | `http://127.0.0.1:18086` |
| Sync | `http://127.0.0.1:18087` |
| Bothost | `http://127.0.0.1:18088` |
| PostgreSQL | Compose 内部 `postgres:5432` |

服务管理使用 `sudo docker compose --env-file /srv/cloister/images.env -f /srv/cloister/compose.yaml`。Access 管理员通过 SSH 在宿主程序内读取 `/srv/cloister/secrets/access-admin-token`，并调用回环地址的 `/v1/admin/*`。PostgreSQL 登录分别按服务签发，共用应用迁移所有者。Access 独占组织签名私钥和 KEK，Project/Sync/Bothost 只挂组织公钥。业务签名密钥是独立密钥对。现有业务互调使用一个专用内网服务令牌。

Project 用 `1000:1000` 运行，只读挂载下列五个独立的宿主文件。由 OAuth 应用负责人为 UID 1000 设置读 ACL。

- 代码集成使用 `/srv/cloister/forge/client-id` 和 `client-secret`，调用身份是 `cloister-forge`，管理员 ID 是 `rc001`，回调为 `/v1/project/gitea/oauth/callback`。
- 网页登录使用 `/srv/cloister/forge/web-client-id`、`web-client-secret` 和 `web-members.json`，回调为 `/v1/project/web/gitea/callback`。Gitea 网页和成员 MCP 使用独立的成员审批记录。原生客户端的设备登记和设备权限仍由 Access 管理。

两个 OAuth 应用都使用 `https://xjrckj.com:18081/gitea`。从 Project 容器实测验证 TLS，Gitea 未认证 API 返回预期的 `403`。Project 和 Access 的登录路径停用 Nginx access log。

## 组织管理员

组织管理员只有 `rc001`，由 `launch.sh` 里的 `CLOISTER_ORG_ADMINS` 指定，各服务共用，其他账号都是普通权限。要增减管理员，改这一行并发布。规则见 [access 的变量说明](../../services/access/README.md#运行)。

## 成员推送前的 Gitea 写名单

本站 Gitea 带「真人写操作」补丁：只有 `/srv/gitea/config/app.ini` 的 `[service] XJR_HUMAN_WRITE_UIDS` 里的账号能写，其余账号推送、建删自己的访问令牌都返回 403 `Site policy: read-only identity`。成员加入后，连廊给 TA 开的 Gitea 账号（或 TA 绑定的自己原有的账号）要能推送，由 Gitea 管理员把该账号的数字 UID 加进这一行并重启 Gitea；不在名单里时，Alcove 的设置页会写明是哪个账号和 UID。同时仍要有仓库写权限：由人在 Gitea 里给，或站点打开连廊的 `CLOISTER_GITEA_GRANT_PROJECT_WRITE`。连廊不改 Gitea 配置。站点前置条件的通用说明见[连接自己的 Gitea](../../docs/instance-configuration.md#站点前置条件成员要能写-gitea)。

## Gitea 成员审核开关

站点管理员在宿主执行 `sudo /srv/cloister/member-review status` 查看当前模式，`on` 开启首次人工审核，`off` 允许已映射账号在 Gitea 登录后免审进入。首次安装默认开启。命令调用本机 Access 的管理员接口，修改即时生效。安装命令文件时，将本目录的 `member-review.py` 以 root 所有、0755 权限安装到 `/srv/cloister/member-review`。

开关只管理网页和 MCP 的成员准入。关闭时，在用户用 Gitea 登录后核对账号与邀请，并记录系统准入决定。重新开启时，系统免审的成员转回待审，原会话失效；人工批准与明确拒绝或撤销的决定继续生效。

## 发布和回退

日常更新通过 PR 合入 GitHub 的 `main` 后发布正式 Release。服务器自动构建、备份、升级并验证五个应用服务及收件端下载包。发布条件和部署记录见[自动更新说明](update/README.md)。以下为首次安装及手动运维命令。

宿主在 `/srv/cloister` 保存 Compose、发布脚本、源码包和回退。PostgreSQL 数据与 Sync blobs 位于 `/srv/cloister/data` 的独立目录。首次将 `compose.yaml` 放到 `/srv/cloister/compose.yaml`，由 root 运行 `prepare.sh`，即可启动 PostgreSQL 并初始化服务登录和凭据。后续发布沿用既有凭据。

从工作树根目录执行。命令接受单个服务名，例如 `project` 或 `access`，省略时发布全部基础应用。按显式目录打包，独立设备运维子目录由其负责人部署。

```bash
ssh -F /path/to/ssh-config xjr \
  'sudo install -m 0755 /dev/stdin /srv/cloister/release.sh' \
  < deploy/xjr-cloister/release.sh

tar --disable-copyfile --no-xattrs --no-acls --exclude=node_modules -czf - \
  package.json package-lock.json contracts fake/package.json e2e/package.json \
  services/access services/project services/sync services/bothost \
  services/gitea-mcp/instance.mjs deploy/xjr-cloister/instance.json \
  deploy/xjr-cloister/compose.yaml deploy/xjr-cloister/launch.sh |
  ssh -F /path/to/ssh-config xjr 'sudo /srv/cloister/release.sh project'
```

Linux 上可省去 BSD tar 专用的 `--disable-copyfile`。服务器解包仍过滤 macOS AppleDouble 文件。发布按源码包 SHA 标记镜像，保留 Compose、镜像标签、启动脚本和发布前的数据库逻辑备份。部署失败会恢复服务配置并重启此前的服务版本。数据库备份用于经核对后的恢复，服务回滚不会回写数据库数据。

Nginx 部署使用 `/srv/cloister/install-nginx.sh < cloister.conf`。脚本先保存公网虚拟主机和旧片段，再验证并 reload Nginx。单独撤回 Cloister 公网路由时调用 `install-nginx.sh remove`，其余位置保留。

公网验收运行 `python3 -B verify.py`。从 SSH 以 root 运行 `verify.py --loopback` 可验证四个健康端点及带令牌的 Access 管理读操作，脚本仅打印状态。网页登录、Gitea 仓库绑定及 MCP 派工由主会话验证。

## 实例配置升级

站点使用现有成员映射文件、现有 Gitea 权限库、原收件端签名公钥和发布来源。站点配置保留原有真人、CI、审查和 Project 只读账号。仓库目录字段在该站点省略，以沿用已安装的仓库委派。WireGuard、备用 SSH 和代理地址仍由站点维护。首次发布实例配置改动前，先从已审查的版本运行[受信更新器安装流程](update/README.md)，以便站点构建启用指定的实例配置并在客户端包中生成公开的实例信息。实例配置各字段见[连接自己的 Gitea、配置成员和仓库权限](../../docs/instance-configuration.md)。

## 云执行状态

当前上线五个基础服务。Bothost 跑真实服务，Orchestrator 和 worker 保持停用。Access 的 `/v1/gateway/resolve` 先用业务签名公钥核验云端令牌（worker 和云端日常 bot 拿到的 `gateway.token`，业务签名的短期 JWT），核验不通过再按已登记的设备网关令牌查找；本部署已给 Access 挂了业务公钥，所以 resolver 这一侧已经能解析 worker 的令牌。启用云执行还缺：接入组织鉴权与审计、能实施租户模型策略的真实 Gatehouse，以及经过 containerd 实测的 worker rootfs。启动环境没有加入 fake，不使用宿主进程执行 agent 任务。

## 成员桌面收件端

`/board/agents` 要求看板成员登录，提供接入说明和带 SHA-256 校验的客户端。发布包只包含两个客户端的 `RELEASE_FILES` 所列文件。更新接收器时，从仓库根目录运行 `python3 deploy/xjr-cloister/package-receivers.py /tmp/cloister-agent-clients.tar.gz`，校验摘要后将包原子替换到 `/srv/cloister/receivers/cloister-agent-clients.tar.gz`，文件需可由 Project 容器读取。接入者在自己的设备上选择对话；服务端不会猜测成员当前打开的是哪一场对话。

### 客户端私库接入

项目负责人用组织身份请求 `GET /v1/projects/:project/repo-setup`，返回 Gitea 网页地址、成员账号、只读账号和可选的 CI 与审核账号（仅 UID 和登录名）。项目服务从实例配置或 `GITEA_REPO_CI_LOGIN`、`GITEA_REPO_CI_UID`、`GITEA_REPO_REVIEWER_LOGIN`、`GITEA_REPO_REVIEWER_UID` 获取协作者信息。

客户端直接建仓需要设备已获本人 Gitea 授权。未获授权时通过网页建仓，再由客户端发起绑定。读取账号保留只读权限，项目服务不代用户写 Gitea。CI 委托和审核范围按站点另行管理。
