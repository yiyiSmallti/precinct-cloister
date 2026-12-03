# xjrckj 连廊自动更新

连廊跟随私有 GitHub 仓库 `yiyiSmallti/precinct-cloister` 的正式 Release。以仓库所有者的个人账号发布 `vX.Y.Z`，标签须指向通过 PR 合入 `main` 的确切提交。仅合入 PR、推送标签、保存草稿或发布预览版都不会上线。

## 发布

1. 通过 GitHub PR 将改动合入 `main`，复制合并结果的完整 SHA。
2. 对该 SHA 发布递增版本号的 GitHub Release。服务器检查发布者、Release ID、标签对象、合并 PR、主分支历史及当前上线版本。
3. 在 Actions 的 **Cloister release reconciliation** 查看签名清单的发送结果。服务器约每分钟检查一次清单。若发布通知漏送，GitHub Actions 每六小时重新核对仓库。

一次更新包括 Access、Sync、Bothost、Project、成员 MCP、对应站点文件和看板上的 Agent 收件端下载包。已安装的桌面接收器由成员自行升级。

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
