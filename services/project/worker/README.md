# Cloister 项目云 Worker

`project-runner.mjs` 是 Orchestrator 的 `SANDBOX_PROJECT_CMD` 入口。它在沙盒工作区启动真实 DeepSeek Harness，使用 SDK 模板中的 Agent、工具注册、模型适配器、权限预设和 Session 持久化服务。进程用 Orchestrator 分配的 `session_id` 创建或恢复同一个 Session，保持运行以接收复审。

## 安装到 rootfs

rootfs 需要可执行的 Node.js 24、可在目标 Linux 架构运行的 dsh 安装和正常的 dsh workspace-write 沙盒依赖。当前验收使用 `@deepseek-ai/dsh@0.2.1-rc.5`。让 rootfs 的 dsh 版本与任务文件的 `dsh_version` 一致，并保留安装时的原生依赖。Worker 默认从 rootfs 内 `/opt/dsh/node_modules` 加载 dsh。

代码任务还需要真正的 Bash 和 Git。Alpine 自带的 BusyBox sh 无法替代 Bash。构建 Alpine 镜像时，先在镜像内安装依赖并验证运行环境。若出现 `landlock-run: exec failed: No such file or directory`，检查命令路径和动态库，保留 workspace-write 限制。

```sh
apk add --no-cache bash git
/bin/bash --noprofile --norc -ec 'git --version && node --version'
```

从空的 Node 层准备 dsh 时，在目标 Linux 镜像构建环境中安装同版本的运行依赖。

```bash
npm install --prefix /opt/dsh --omit=dev @deepseek-ai/dsh@0.2.1-rc.5 \
  @deepseek-ai/dsh-launch-environment@0.2.1-rc.5 @deepseek-ai/dsh-llm@0.2.1-rc.5
```

从仓库根目录将这些适配器文件安装到外置 rootfs。下面的 `ROOTFS` 是镜像制作时的挂载目录。

```bash
install -d "$ROOTFS/opt/cloister/project-worker"
install -m 0644 services/project/worker/{session-runner.mjs,index-session.mjs,index-gateway.mjs,project-runner.mjs,project-runtime.mjs,project-worker.patch.yml,report-tool.mjs,snapshot.mjs,gateway.mjs} \
  "$ROOTFS/opt/cloister/project-worker/"
```

### 普通工作区云会话

发布前把与 Alcove 匹配的 Index 运行时包安装到目标 Linux 镜像。下面的 `RUNTIME` 指向发行包的 runtime 目录。只复制 Index 程序和依赖清单，在目标架构安装生产依赖。程序目录由镜像维护者管理，任务用户只读。

```bash
install -d "$ROOTFS/opt/alcove/index"
cp -R "$RUNTIME/index/." "$ROOTFS/opt/alcove/index/"
install -m 0644 "$RUNTIME/package.json" "$ROOTFS/opt/alcove/"
# 在目标 Linux 镜像内执行
npm install --prefix /opt/alcove --omit=dev
CLOISTER_INDEX_ROOT=/opt/alcove CLOISTER_DSH_NODE_MODULES=/opt/dsh/node_modules node e2e/cloud-session.mjs
```

托管 Codex 与桌面端使用同一个 precinct-runtimes 适配器。将该仓库 aa75d86 的 adapter/common 和 adapter/codex 放到镜像的 `/opt/alcove-codex/adapter/`，并写入仅含 `{"type":"module"}` 的 adapter/package.json。使用该版本 releases.json 锁定的官方 Codex CLI 0.172.0，校验对应 Linux 架构的 npm 包完整性后将 vendor 目录下的平台文件安装到 `/opt/alcove-codex`，保留 bin、codex-path 和 codex-resources，设置 codex 软链接指向 bin/codex。以普通沙盒用户复测上面的命令，同时设置 `CLOISTER_CODEX_ROOT=/opt/alcove-codex`。保持网络命名空间隔离，适配器只使用本地回环及现有网关套接字。个人登录的 codex-native 不在支持范围内。

先更新外置 Worker 和编排器，再启用 BotHost、插件及客户端。普通会话按派发时的运行时、模型 ID 和思考强度启动。模型须由组织 Gatehouse 的 Messages 接口提供，本机 API 密钥和地址不会上传。旧请求未传入选择时使用原有 DSH 配置。快照恢复沿用原会话设置。

每个普通云环境可配置 1 至 10 核 CPU、1 至 16 GiB 内存。创建和恢复会话时独立校验每个环境的规格。每位用户可创建多个环境，账号没有环境数量、并发数或累计 CPU 和内存上限。实际可用资源受宿主机容量限制。

在 **Orchestrator** 的启动环境中选择项目入口。该命令的路径按沙盒内部路径解释，普通工作区任务使用独立的会话入口。

```text
SANDBOX_CMD=/usr/local/bin/node /opt/cloister/project-worker/session-runner.mjs
SANDBOX_PROJECT_CMD=/usr/local/bin/node /opt/cloister/project-worker/project-runner.mjs
```

若镜像把 dsh 装在其它路径，可在 rootfs 中的启动脚本内设置 `CLOISTER_DSH_NODE_MODULES`，再用 `exec` 调用上面的 Node 命令。选择不同 Gatehouse 模型时同样在这个脚本设置 `CLOISTER_DSH_MODEL`，默认是 `deepseek-v4-flash`。这些变量从沙盒入口读取，Orchestrator 不会转发宿主自定义环境变量。

Orchestrator 将工作区挂载为 `/workspace`，并提供 `CLOISTER_TASK_FILE`、`CLOISTER_GATEWAY_SOCKET` 和 `CLOISTER_SECRETS_DIR`。适配器把 dsh 的 Anthropic Messages 请求流式发送到现有 Unix socket 的 `/gatehouse/v1/messages`。每次请求重新读取沙盒挂载的 `gateway.token`，使用 Bearer 授权，拒绝其他目的地和重定向。代码类任务继续由 Orchestrator 注入已有的 `cloister-cli` 与 Git 工作区配置。dsh 会过滤命名含 `SECRET` 的环境变量，项目 Runner 使用 Bash 启动文件补回凭据挂载目录路径，Git 包装器继续从挂载文件读自己的令牌。

## 输入、交付与恢复

- 首轮使用任务文件的 `prompt`。后续从 stdin 接收 JSONL，每条包含 `type: "message"`、`input_id` 和 `text`。Worker 顺序处理，已接收的 ID 在重复传输时只执行一次。
- Worker 通过 dsh 注册的 `orchestrator_report` 工具发出 `{"type":"report","report":{"state":"ready","summary":"…","deliverable":{…}}}`。支持 `file`、`code`、`answer`，交付类型以任务为准。代码任务先运行 `cloister-cli branch` 取得本次派单的分支，在该分支提交并推送。重新派单后分支可能变化。代码报告采用 `cloister-cli pr open` 返回的仓库、分支和 PR 编号。普通助手回复不会产生交付。完成一轮后保持 Session 等待复审。
- 文件类 `ready` 在最外层另带 `capture_ack: true`。Orchestrator 保存本轮文件快照后通过 stdin 回 `{"type":"report_captured","report_seq":1,"report_capture_id":"capture_…"}`。适配器收到回执后才完成 dsh 工具调用和继续后续输入。已确认的序号随输入台账恢复。
- dsh 使用 `workspace-write` 和原生审批策略。当前项目任务 stdin 只有消息通道，缺少交互审批答复时 dsh 按自身规则拒绝需要批准的动作。复审消息不会授予工具权限。
- 适配器在已完成的回合后刷盘，再把原生 dsh Session 和附件收进 `$HOME/sessions/project-<session_id>.jsonl`。同目录的 `-inbox.jsonl` 记录已处理和待处理的输入。这样 Orchestrator 现有的 flat JSONL 快照能够采集两者。收到 SIGTERM 后入口用 EOF 通知 dsh 适配器停止，适配器取消当前回合、刷盘并保留未完成的输入。恢复时解包原生记录并按同一 Session ID 恢复，不会把已完成的初始任务再次发送给模型。工作区文件由 Orchestrator 独立快照和恢复。

## 本地可复现验收

从仓库根目录执行。测试用真实 dsh 和原生文件工具，模型响应由本地 Unix socket 固定脚本控制，无需生产模型、容器或服务。

```bash
CLOISTER_DSH_NODE_MODULES=/opt/dsh/node_modules \
  node e2e/project-worker.mjs
```

默认写出 `e2e/report/project-worker-report.json`。可传一个文件路径作为第一个参数。报告记录实际 dsh 版本、经 Unix socket 的模型请求、三种结构化交付、文件捕获握手，以及沙盒 Bash 通过现有 `cloister-cli` 发出的 PR 请求。测试中的模型、PR 服务和 Orchestrator 捕获回执由本地验收程序提供。

## Alcove 普通云会话

部署时先安装以上文件，再更新编排器和启动环境。若已有启动脚本显式指定 SANDBOX_CMD，务必一并更新。e2e/sandbox/runner.js 只供测试镜像使用。确认没有正在执行的任务后重启编排器。

普通任务使用同版本 DSH 和组织网关，每次派发执行一轮。会话入口只返回主助手的最终文本，不注册项目交付工具。编排器在沙盒成功退出且工作区与会话保存完成后，将文本写入 finished 事件的 summary，供 Index 展示。空回复和模型错误会让进程以非零状态退出。超过 11000 个 Unicode 码点的回复会截断并标注。

在装有上述 DSH 依赖的环境运行 `CLOISTER_DSH_NODE_MODULES=/opt/dsh/node_modules node e2e/cloud-session.mjs`。再从 Alcove 空白组织工作区派发只读算术任务，确认 Index 卡片包含答案、文件未改变、写入权回到设备。
