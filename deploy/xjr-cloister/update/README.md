# xjrckj 连廊自动更新

连廊跟随 GitHub 仓库 `yiyiSmallti/precinct-cloister` 的正式 Release。以仓库所有者的个人账号发布 `vX.Y.Z`，标签须指向通过 PR 合入 `main` 的确切提交。仅合入 PR、推送标签、保存草稿或发布预览版都不会上线。

## 发布

1. 通过 GitHub PR 将改动合入 `main`，复制合并结果的完整 SHA。
2. 在该 SHA 上打递增版本号的标签并推送（`git tag vX.Y.Z <SHA> && git push origin vX.Y.Z`）。Actions 的 **release gate** 核对标签在 `main` 上，再跑 contracts 与全部 e2e；推标签本身不会上线。
3. release gate 通过后，用所有者账号发布：`gh release create vX.Y.Z --verify-tag --generate-notes`。服务器检查发布者、Release ID、标签对象、合并 PR、主分支历史及当前上线版本。
4. 在 Actions 的 **Cloister release reconciliation** 查看签名清单的发送结果。服务器约每分钟检查一次清单。若发布通知漏送，GitHub Actions 每六小时重新核对仓库。

一次更新包括 Access、Sync、Bothost、Project、成员 MCP、对应站点文件和看板上的 Agent 收件端下载包。已接入自动更新的桌面收件端使用原成员授权读取签名清单和安装包，在原会话内切换收件代码。旧安装的一次接入步骤见[桌面收件端说明](../../../services/agent-inbox/README.md)。

## 第一次启用实例配置

发布包含实例配置的首个版本前，在站点从同一已审查版本运行 `sudo bash deploy/xjr-cloister/update/install.sh`。安装器持更新锁，备份旧文件并更新宿主机的控制器与收件端打包脚本。新控制器为 Project 和成员 MCP 选择 xjr 的公开配置，新打包器从同一份配置生成桌面包。旧脚本无法生成包里的 `receiver-instance.mjs`。站点的账号映射、凭据、数据库和发布信任配置继续由现有目录提供。

## 服务器检查

```sh
sudo systemctl status cloister-release-hook.service cloister-update.timer
sudo journalctl -u cloister-update.service -n 50 --no-pager
sudo python3 -IB /srv/cloister/update/controller.py --status
sudo python3 -IB /srv/cloister/update/controller.py --check
```

`state/current.json` 记录健康检查通过的版本。修复部署故障后，用 `--retry vX.Y.Z` 重试该版本，也可通过 PR 发布修复版本。已经上线的版本重复扫描不会重建或重启。提交内容或发布身份有变化时请创建新版本号。

## 发布来源与安装

宿主运行受信任的更新器，使用私库的只读 SSH deploy key 获取 Git 对象。GitHub 原生 release webhook 和 Actions 的签名清单分用两把密钥。原生事件使旧清单失效，主分支上的工作流通过临时只读权限读取 Release、标签与 PR，向服务器发送 HMAC 签名清单。回调服务仅能写自己的收件目录。

- 运行 `update/install.sh` 安装更新器和 systemd 单元。宿主更新器单独维护，新的应用 Release 只更新应用。安装脚本会把旧程序和单元保存到 `/srv/cloister/rollback/`。
- `/srv/cloister/update/config.json` 指定 `repo`、`repo_id`、`owner_uid`、私库的 bare 镜像 `git_dir`、接收文件 `github_state`、专用非 root 账号 `github_state_uid` 和清单有效期 `snapshot_max_age_seconds`。只读 deploy key 和固定的 GitHub SSH 主机密钥由宿主保管。
- systemd 通过 `LoadCredential` 传入 `github-webhook-key` 和 `github-reconcile-key`。原生 webhook 使用前者的文本值，Actions 使用后者的 64 位十六进制值。将 Actions 密钥保存为仅允许 `main` 分支使用的 GitHub Environment `cloister-release-reconcile` 的 `XJR_CLOISTER_RECONCILE_KEY`。
- 在站点 TLS 虚拟主机用 `install-nginx.sh install release-hook < update/hook-nginx.conf` 安装两个 POST 回调路径。GitHub 仓库的原生 webhook 订阅 release 事件，发送到 `https://xjrckj.com:18081/cloister-update/github`。工作流将清单发送到同主机的 `/cloister-update/reconcile`。
- 启用 `cloister-release-hook.service`，手动运行主分支的 reconciliation 工作流，核实 `controller.py --check` 成功后启用 `cloister-update.timer`。

## 升级和恢复

服务器先构建五个应用镜像，再备份当前镜像、站点配置、收件包、PostgreSQL 数据和成员 MCP 状态。切换前按摘要核对已应用迁移。兼容的新增表、可空字段和索引可随发布自动应用。无法证明兼容的迁移会阻止切换，需要单独评估旧版本读写和恢复条件。

服务健康检查失败或切换被中断时，更新器恢复此前验证过的运行版本，并保留其间产生的业务数据。恢复材料的具体目录在本次部署记录中。不要直接用旧数据库覆盖在线数据。

在仓库根目录以普通用户运行隔离验收：

```sh
python3 -IB deploy/xjr-cloister/update/acceptance/release-flow.py
```


## 桌面收件端签名

更新器根据已持久化的健康部署记录核对版本、提交和收件包 SHA-256，使用宿主专用 Ed25519 密钥签发 `/srv/cloister/receivers/release.json`。Project 只读访问该目录，桌面通过已授权的连廊 MCP 获取清单和对应摘要的包。验签公钥随首装包分发。

生产私钥由 root 保存在 `/srv/cloister/update/secret/receiver-release-ed25519.pem`，权限为 0600。续用原密钥才能让已安装的接收端继续验证正式版签名。恢复服务器时连同私库只读凭据一并恢复既有密钥。签名模块属于独立维护的宿主更新器，安装方法同上。


## 按成员准入的首次切换

首次切换前，从目标 Release 单独安装其宿主更新器（见上方安装步骤），并通过正式 Release 部署整套服务。更新器构建 Project 时将延迟启用写入镜像，即使使用宿主保留的启动脚本也会生效。xjrckj 在写入健康部署收据后，再在该版本的 Project 容器内启用成员准入。切换前失败可恢复旧版本，此时不会接受新的成员准入决定。切换后，自动更新器的回退目标已经支持按成员校验；不要将数据库与不支持该规则的历史程序手工组合恢复。数据库快照及回退材料由更新器继续保管。

启用时只承接原本符合条件的组织成员，后续新增成员需要一次审批。基线只写一次，容器重启和重复扫描都不会重新批准已被撤销的成员。

### 从 v0.1.5 升级到含三层协作与 Gitea 审核开关的版本

先用本地 PostgreSQL 的 `initdb`、`pg_ctl` 和 `psql` 运行 `python3 -IB deploy/xjr-cloister/update/acceptance/main-transition.py`。它在私有 Unix socket 上建临时库，输出对比 v0.1.5 的四服务迁移清单、原始 SHA-256 和旧写入查询结果。对最终 Release 的确切合并提交复核输出。

由宿主 operator 在 root 控制的 `/srv/cloister/update/migration-approvals/<完整 release commit>.json`（0600）为 access/011、project/517、project/518、sync/106、sync/107 各填一条记录。键为输出的完整 owner/文件名，值包含 `sha256` 和有实际验收依据的 `old_writers_compatible`。517 和 107 还须匹配更新器内固定的路径及文件摘要。access/012、bothost/312、project/519 按普通规则检查。站点接管列表须包含 cloister.conf 才会更新公网路径；这次 selector 扩展要求现场片段其余字节完全相同。

切换及可回退验收期间隔离业务写入和后台派单，保持 Gitea 人工审核开启。旧 Project 无法处理新版 awaiting 工单的正常开工流程。确认旧镜像、配置及恢复材料可用后，在隔离状态完成新版检查，再开放写入。恢复程序会保留已提交迁移和业务数据；开放新版业务写入后，回切旧程序须先处理其无法消费的在途状态。宿主安装、现场写入隔离和审批均由 operator 执行。

### 组织设备模型网关

保留站点自行维护的 compose.yaml，并由发布更新 launch.sh。先在站点准备启用组织鉴权和审计的 Gatehouse，确认 https://xjrckj.com:18081/v1/access/org-model/v1/chat/completions 未携带令牌时返回 401。组织管理员在主机单独准备与鉴权插件配对的服务密钥文件 /srv/cloister/secrets/access-gateway，属主 root、组 1000、权限 0640。不得写入多个服务共享的 optional.env。

从已审查版本安装更新器后，下一次正式发布只给 Access 增加该文件的只读挂载。未配置该文件的旧站点不改变挂载。启用后保留文件，轮换时同步更新鉴权插件和 Access。验证已批准的组织工作区能自动获得网关地址、未授权请求被拒绝、审计已入库。
