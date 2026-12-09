# 连廊隔离 Agent 会话接入

按 [ADR 0008](https://github.com/yiyiSmallti/precinct-charter/blob/main/docs/adr/0008-three-tiers-and-alcove-as-ade.md) 的设计，装了 Alcove 的成员（有已批准的设备，且设备上的 bot 实例 14 天内连过连廊）不用本目录：派单以 `issue.assigned` Trigger 经 `cloister` 插件送到本机的 Index，也不再给他发收件邀请。这里把派单直接送进 Pi 或 Claude Code 对话的方式降为兜底，只供没装 Alcove 的成员。这一分流已实现（`services/project` 的 `offer`：这类成员直接派到设备，不建收件邀请），其余成员仍走本目录。

接收器负责在在线对话里显示邀请。真正的开始权限由连廊浏览器决策页授予。同一个派单有多个在线接收器时，服务端选择本人确认的接收器。

## 接入边界

- 使用相邻 `services/agent-inbox` 的 `openState`、`exclusive`、`connectRemote` 和 `cycle`。共享代码维护该成员的 OAuth、receiver、持久 proof、轮询、claim 和 ACK。本目录没有 OAuth 端点、服务端提交器、独立数据库或 approval 工具。
- 邀请内容白名单为固定提示、派单 UUID、代次及安装站点上的 `/board/dispatch/<offer>/<receiver>` 确认链接。实际链接与当前绑定逐字比较。标题、描述、proof 和认证数据不进入提示。浏览器按本人会话校验授权，模型的任何答复都不能调用决策。
- 只有共享接收器拿到服务端 claim，验证成员、receiver、派单和代次后，宿主才接收正文。Pi 在空闲时立即显示邀请且不启动模型回合。批准后的新任务进入绑定对话。适配器提供呈现和展示回执，不根据模型的自然语言自动标记业务任务完成。
- Pi 在空闲对话中插入消息后返回展示回执，忙碌时让共享接收器等待。Claude Channel 发送成功只证明写入 stdio，官方协议没有展示回执，因此该通道发送后保留未确认展示状态。浏览器确认及 claim 仍由服务端处理。
- 启动器要求显式指定已绑定的 profile、conversation、CLI 和绝对工作目录。Pi 要求实际 TUI 和 `--no-session`，会话切换、退出或重载时停止。已提交但展示状态不明的事件会由共享接收器暂停，避免跨会话重发。

## 安装与隔离 QA

开发工作树内可运行下列 QA。发布包只包含下文列出的文件。依赖在独立 `npm/` 安装，根 workspace、业务服务镜像和根 lock 无需调整。

```sh
./install.sh
CLOISTER_INSTANCE_FILE=/absolute/path/to/instance.json ./qa/check.sh
```

QA 使用合成事件和临时目录，输出只包含断言结果。Claude 的 MCP stdio 检查核对握手、通知、方法权限和错误身份拒绝。共享接收器检查调用真正的 `cycle`，使用离线的服务响应证明仅展示邀请不会执行 claim。Pi 检查启动本机真正的 Pi TUI，并通过标准 MCP `resources/subscribe` 和 `notifications/resources/updated` 在没有敲入提示的情况下把邀请送到对话中。QA 验证模型回合数为零，并确认合成的私有标题和正文均未进入显示。

## 正式下载包

Claude Code 和 Pi 共用桌面收件端的正式版更新。在线时，收件轮询在当前宿主会话内切换版本，保留已展示通知和等待确认的状态。宿主启动器与界面扩展的修改会在下次正常启动时加载。原有 profile、conversation 和可执行文件路径继续有效。旧版本首次接入见[桌面收件端的原地升级说明](../agent-inbox/README.md#已安装-v010-或-v011)。

将看板下载的目录展开，保持 `agent-inbox/` 和 `agent-channels/` 并排。需要 Node.js 24、npm、已安装的宿主与可访问的浏览器，支持 macOS / Linux / Windows。macOS 的共享接收器安装会用 Xcode Command Line Tools 编译钥匙串辅助程序。登录使用被允许接单的本人 Cloister 账号。

```sh
node ./agent-inbox/install.mjs
node ./agent-channels/install.mjs
```

如需在后台持续自动收件，请在**征得用户明确同意后**使用 `node ./agent-inbox/service.mjs install --profile <profile>` 添加到当前用户的系统启动项 / 系统服务（Windows 计划任务、macOS LaunchAgent 或 Linux systemd --user）。

每个接收对话选用独立 profile 和 conversation。示例中的绝对路径用实际解包位置、CLI 路径和工作目录替换。

| 宿主 | bind-stdio 的 executable | 正式启动入口 |
| --- | --- | --- |
| Pi | `/path/to/agent-channels/pi-extension.mjs` | `agent-channels/run-pi.sh PROFILE CONVERSATION /absolute/path/to/pi /absolute/workdir` |
| Claude Code | `/path/to/agent-channels/claude.mjs` | `agent-channels/run-claude.sh PROFILE CONVERSATION /absolute/path/to/claude /absolute/workdir` |
| Antigravity (agy) | `/path/to/agent-channels/agy.mjs` | `agent-channels/run-agy.sh PROFILE CONVERSATION [PROJECT_ID]`（也可直接用 `inbox.mjs run` 驱动 `agy.mjs`） |

```sh
node ./agent-inbox/inbox.mjs login --profile my-pi
node ./agent-inbox/inbox.mjs bind-stdio --profile my-pi   --executable /path/to/agent-channels/pi-extension.mjs --conversation pi-work
./agent-channels/run-pi.sh my-pi pi-work /absolute/path/to/pi /absolute/workdir
```

调用 Claude 时换用表中对应 executable 和启动器。正式启动器使用同一个共享接收器循环，勿对同一个 profile 另起 `inbox.mjs run`。退出即停止。Cloister OAuth 到期后退出宿主，在同一 profile 重新登录，再启动。receiver proof 沿用原私有文件，由共享 MCP 传输仅通过专用 HTTP 请求头发送。

Pi 使用临时会话。Claude 的正式启动器生成只供该次启动使用的私有 MCP、hooks 配置和 Claude profile。登录后先通过 Claude 自己的开发 Channel 确认。认证尚未完成时不会附着已有日常对话。用户在连廊确认并完成 claim 之前，Pi 拒绝工具调用，Claude 的临时 `PreToolUse` hook 拒绝工具调用。开始后继续使用宿主自身的工具权限规则；宿主无法授予连廊开始权。

### 发布清单

`agent-channels/` 包含以下文件：

```text
README.md
install.sh
install.mjs
run-pi.sh
run-claude.sh
run-agy.sh
pi-extension.mjs
claude.mjs
claude-channel.mjs
claude-gate.mjs
agy.mjs
presentation.mjs
inbox-bridge.mjs
npm/package.json
npm/package-lock.json
```

`agent-inbox/` 使用共享接收器发布清单，Channel 所需入口为 `inbox.mjs`，运行时需该目录的 `state.mjs`、`storage.mjs`、`oauth.mjs`、`codex.mjs`、`stdio.mjs`，以及 `keychain.swift`、`install.sh`、`README.md` 和 `npm/{package.json,package-lock.json}`。安装时生成的 `bin/`、`node_modules/`、`qa/`、验收结果、登录态和 receiver proof 不随包分发。

## Claude Code 的客户端限制

本机核验为 Anthropic 签名的 Claude Code 2.1.332，普通配置的原生登录有效。新建的隔离 profile 没有登录，需要本人完成 Claude 官方认证。该版本 `--no-session-persistence` 只适用于 `--print`，所以正式启动器让交互会话的厂商原生记录仅存在当次私有临时目录，退出时删除。Channels 的开发提示由用户逐会话确认，启动器不改日常配置或组织许可。各用户使用自己的 Anthropic 登录，连廊只处理 Cloister OAuth。

Claude Channels 当前为研究预览。裸 MCP Channel 使用 `--dangerously-load-development-channels server:cloister-dispatch`。普通 `--channels` 只加载允许列表插件。Team/Enterprise 需组织允许，开发参数不能越过组织禁用。Claude 对 stdio 通知没有真实展示回执，适配器不把单纯写入当成展示确认。标准 MCP 客户端是否自动把订阅通知显示在对话里，取决于宿主 UI，Pi 是本机已验收的通用宿主示例。
