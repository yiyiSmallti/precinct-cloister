# 连廊成员桌面收件端

按 [ADR 0008](https://github.com/yiyiSmallti/precinct-charter/blob/main/docs/adr/0008-three-tiers-and-alcove-as-ade.md) 的设计，仅装了 Alcove 的成员（有已批准的设备，且设备上的 bot 实例 14 天内连过连廊）派单会以 `issue.assigned` Trigger 经 `cloister` 插件直接送到本机的 Index，不再发这里的收件邀请；如果该成员同时注册了本目录的 `agent-inbox` 接收端，则会双端同时收到待确认邀请，先确认开工的一端成为唯一执行端，另一端自动取消。未装 Alcove 的成员继续直接走本目录。

接收器把派给当前成员的连廊任务通知送到一个明确绑定的对话。Codex 会先问“收到这个任务，是否开始？”，并显示本人确认链接。打开链接后可在看板查看派单人提供的标题和正文。只有本人在已登录的看板上确认并选择该接收器后，它才领取本代任务、发送执行内容并回报结果。同一成员的不同桌面可同时收件，由看板决定唯一执行端。

已经登录并绑定过对话的用户，请先看下方“已安装 v0.1.0 或 v0.1.1”。完成一次原地接入后，继续用原目录和原启动命令即可。

## 安装和登录

需要 Node.js 24 或更高、npm，支持 **macOS / Linux / Windows**。macOS 需 Apple Command Line Tools，登录默认使用 Mac 登录钥匙串；Linux 与 Windows 需桌面浏览器，首次登录须显式指定 `--credential-store file` 将凭据保存在当前用户的私有目录（Windows 为 `%LOCALAPPDATA%\Cloister Agent Inbox\<profile>`，Linux 为 `~/.local/state/cloister-agent-inbox/<profile>`）。

进入下载包的 agent-inbox 目录，跨平台运行（macOS/Linux 也可继续使用 `./install.sh`）：

```sh
node install.mjs
node inbox.mjs login --profile my-inbox
```

Linux / Windows 将登录命令换成：

```sh
node inbox.mjs login --profile my-inbox --credential-store file
```

### 常驻运行与系统启动项（须经用户同意）

桌面收件端需要常驻后台轮询以持续接收连廊派单通知。**在征得用户明确同意后**，可使用跨平台服务管理工具将其添加到当前用户的系统开机启动项 / 后台服务中（`install` 会先展示将创建的服务名称、触发方式与启动命令并要求确认，未经同意不会写入任何系统配置）：

- **Windows**：注册当前用户的登录触发计划任务（`schtasks /Create /SC ONLOGON /RL LIMITED`，无需管理员权限）
- **macOS**：注册用户级 LaunchAgent（`~/Library/LaunchAgents/com.cloister.agent-inbox.<profile>.plist`）
- **Linux**：注册用户级 systemd 服务（`~/.config/systemd/user/cloister-agent-inbox-<profile>.service`）

```sh
# 交互确认后添加为当前用户的系统启动项 / 服务（Agent 自动化需先征得用户同意再追加 --yes）
node service.mjs install --profile my-inbox

# 查看状态或卸载移除
node service.mjs status --profile my-inbox
node service.mjs uninstall --profile my-inbox
```

安装脚本使用本目录 npm/package-lock.json 单独执行 npm ci。macOS 会编译本地钥匙串助手。接收器在线时检查正式版更新。

登录使用安装包配置的连廊站点，进入该站点的客户端同意、看板登录及成员确认。回调只监听本机临时端口，校验 OAuth state、issuer 和 PKCE。profile 与首次绑定的站点关联。切换站点时使用该站点的安装包和新 profile。历史 xjr profile 在原站点继续使用原账号和对话。需要重新网页登录时，先停止 run，再用原 profile 运行 login。

站点发布者使用 `deploy/xjr-cloister/package-receivers.py --instance-file /绝对路径/instance.json 输出包路径` 生成分发包。脚本默认使用源码中的 xjr 站点配置，只将 `version`、`publicOrigin` 和选填的 `receiver` 写入 `agent-inbox/receiver-instance.mjs`。请把该文件与两个接收器目录一起分发。直接从源码运行时，通过 `CLOISTER_INSTANCE_FILE` 提供站点配置的绝对路径。

## 正式版自动更新

配置了 `receiver.repo` 和 `receiver.publicKey` 的收件端启动后使用原成员授权，每五分钟检查一次本站的正式 Release。更新包先校验 Ed25519 签名、版本、SHA-256 和发行站点，再安装到原安装根的 `.cloister-updates/`。下载或安装失败时，本轮继续使用当前版本。省略 `receiver` 会关闭自动更新，登录和收件照常工作。已完成的程序包会保留，同一站点的多个 profile 可以共用一个安装目录。

收件端在两次收件轮询之间切换。Codex 使用原 socket 和 thread，其他适配器使用原会话标识。账号、OAuth、receiver proof、投递记录和待确认任务继续使用原 profile。Mac 钥匙串继续由原路径上的助手读取。关闭收件端期间错过的更新，会在下次运行时检查。

### 已安装 v0.1.0 或 v0.1.1

旧版需要一次接入。把连廊看板“接入 Agent”中的安装提示词发给已接入的 Agent，由它下载新版、校验 SHA-256 并解压到**另一个目录**。等当前轮询或任务到达可暂停的位置，停止旧收件进程。Codex 的 app-server 和对话可以继续打开。在新解压目录运行下列命令，把路径和 profile 换成之前实际使用的值：

```sh
node ./agent-inbox/adopt.mjs "/原安装根目录" --profile my-inbox
```

原安装根目录应同时包含 `agent-inbox/` 和 `agent-channels/`。曾经用过 `--state-dir` 的接收器，在命令末尾加上相同的绝对路径。看到“已为原安装启用正式版自动更新”后，回到**原目录**用以前的启动命令继续收件。该操作复用现有登录和绑定。每个安装目录接入一次即可，共用这个目录的其他 profile 仍使用各自的账号和对话。

## 接到 Codex 专用对话

Codex 客户端和接收器要连到**同一台 app-server**。如果已有自己的专用本机 Unix socket，可直接使用。也可以在一个终端运行以下命令，新开前台 app-server；关闭该终端即可停止。

```sh
SOCKET_DIR="$(mktemp -d)"
printf '%s\n' "$SOCKET_DIR/codex.sock"
codex app-server --listen "unix://$SOCKET_DIR/codex.sock"
```

在另一个终端设置 `SOCKET` 为刚才打印的绝对路径，`WORKSPACE` 为这次任务可以使用的专用工作目录。创建、绑定新对话：

```sh
node inbox.mjs bind-codex --profile my-inbox --socket "$SOCKET" --workspace "$WORKSPACE"
node inbox.mjs status --profile my-inbox
```

打开绑定对话；将 THREAD_ID 设为上一条命令返回的 conversation UUID：

```sh
codex --remote "unix://$SOCKET" resume "$THREAD_ID"
```

如果已有**专为收件选定**的对话，可用 `--thread "$THREAD_ID"` 替换 `--workspace "$WORKSPACE"`。仅接受精确 UUID。绑定后不可把同一 profile 指向另一个对话。

在安装目录的另一终端启动接收器：

```sh
node inbox.mjs run --profile my-inbox
```

Ctrl+C 停止轮询。重新启动时沿用原 profile 和 socket 路径。Codex 未空闲时推迟投递；通知使用其会话队列。实际 assistant 回复包含固定问句和可信链接、且通知 turn 没有工具调用后，才提交 offer ACK。ACK 证明消息已出现在会话，不代表人已阅读或同意。聊天中任何人或模型发“是”“开始”都不会触发 claim。任务正文只会出现在确认后的执行 turn。

通过同一 receiver 的持久 proof 和成员 OAuth 补收。执行状态按成员、接收器、会话、offer UUID、generation 和 phase 关联。确认后仅报告匹配执行 turn 的最终结果；Codex 中途失败或未返回约定的结果 JSON 会作为失败处理。文件入库、正式发布和代码合并仍取决于服务端各自的证据与规则。

若宿主已收到请求而连接在回执前断开，重启后先检查同一对话历史。对于无法从历史判明是否已经执行的非幂等提交，会保留待核对状态，不重复启动。可运行 status 查看该 profile 的待处理记录数，再在所绑定对话核对。用户可以重新派发新一代任务。

## 其他 Agent 的 stdio 适配器

Claude/Pi 用户也可使用同一下载包相邻 agent-channels 目录的接入方式。自定义宿主可提供绝对路径的可执行程序：

```sh
node inbox.mjs bind-stdio --profile my-inbox --executable "$ADAPTER" --conversation "$CONVERSATION_ID"
node inbox.mjs run --profile my-inbox
```

每次调用启动一次程序，stdin 读取一个 JSON 对象，stdout 返回一个 JSON 对象后退出。stderr 不采集。适配器只收到宿主基本环境，不传 receiver proof、OAuth 凭据、看板 Cookie 或本地密钥。必须按 conversation 精确路由并**持久化 event key 去重**。

协议版本为 `cloister.inbox.v1`。所有请求和响应都包含相同的 `protocol, key, member, receiver, conversation, id, generation, phase`。请求另含 `method, project_id, issue_id, decision_url`。offer 的 decision_url 是本站固定路径 `/board/dispatch/<id>/<receiver>`。

| method | 接收器请求 | 宿主返回 |
| --- | --- | --- |
| inspect | 按 key 查询现有投递和执行结果。不含正文。 | 尚无记录时 `status:"missing", idle:true/false`。仍在排队时 `status:"pending"`。已在正确对话展示后 `status:"displayed"`。 |
| deliver / offer | 仅固定通知 text、标识和可信链接。 | 按 key 幂等提交。后续 inspect 必须提供独立的展示回执，单纯写入 stdin 或队列成功不足以 ACK。 |
| deliver / start | 服务端 claim 成功后的 text 和 `task:{title,body,kind,repo}`。 | 只在绑定会话执行一次。后续 inspect 返回 `status:"finished", state:"completed"或"failed", summary:"供派单人查看的简短结果"`。 |

适配器不能用 finish/ACK 代替本人授权，也不能将自己生成的消息当作看板决策。通用适配器的“已展示”“已完成”由宿主提供可靠证据；不能证明时继续返回 pending。

## 本地数据和隔离验证

macOS 默认目录为 `~/Library/Application Support/Cloister Agent Inbox/<profile>`。Linux 为 `${XDG_STATE_HOME:-~/.local/state}/cloister-agent-inbox/<profile>`。可用 `--state-dir` 指定本人私有绝对目录。receiver UUID 和投递状态存于本地 SQLite；每个 receiver 独有的 receiver.proof 使用 0600。文件凭据存储仅在首次登录显式选择后启用，oauth.json 以 0600 原子更新。状态目录须为 0700；拒绝不安全的符号链接、共享写目录和宽权限的凭据文件。断线或重登时保留这一整套状态。同一 profile 同时只允许一个登录、轮询或刷新进程。

`node inbox.mjs logout --profile my-inbox` 删除本机凭据。需要立即撤销现有服务器会话时，同时在看板退出该次登录。程序不记录授权码、任务正文、模型回复或对话历史；Codex 自己会按其会话规则保存用户可见的对话。

隔离验收用 `run --only-offer "$OFFER_ID"` 仅投递指定任务。受控 QA 登录可指定 `login --login-helper "$HELPER"`，helper 须使用本人所有且不可被其他用户修改的绝对路径。它从 stdin 读取一行 `{"purpose":"receiver_login","authorization_url":"…"}`，只完成本次桌面 OAuth 的浏览器流程。回环回调由原接收器处理。生产验收脚本、测试结果和临时 Codex 配置不属于分发包。


### 隔离公网验收交接

仅在测试代码所在工作树使用 `public-qa.mjs CONTROL_DIR LOGIN_HELPER MEMBER`。三个参数依次为本人 0700 控制目录、本人拥有且其他用户不可写的 helper 绝对路径、预期的连廊成员 ID。生产下载包不带这个驱动。接收器在单独临时目录中创建和清理测试对话，从不选择最近的对话。主控方通过独立看板会话创建派单及决定是否开始。

helper 从 stdin 读取一行 JSON，字段固定为 `purpose="receiver_login"` 和 `authorization_url`。它完成浏览器登录、成员确认并让浏览器访问授权 URL 中登记的回环 callback，成功退出码为 0。不要打印 URL、Cookie、state、授权码或会话内容，接收器等待浏览器最多五分钟。回环 callback 校验 PKCE 所属流程的 state 和 issuer，SDK 随后换码。helper 不能取得 PKCE verifier、refresh、bearer 或 receiver proof。普通登录使用默认浏览器，亦采用相同回调。

1. 主控先启动同机浏览器 helper 服务。只运行一份 QA 接收器。它写出的 `ready.json` 包含成员 ID、receiver、专用会话 UUID。没有 ready 时，主控不要创建派单。
2. 主控为本笔派单写入 `offer.json`，必填 `id`（offer UUID）、`generation`（整数）和 `offer_only`（布尔值）。审批前展示测试用 true。完整执行测试显式用 false，并提供 `expected_text` 以核验约定的 qa-proof.txt 文件。
3. `displayed.json` 表示原生 Codex TUI 已渲染、同回合 assistant 提示与可信链接通过核验、服务端接受 offer ACK。只展示模式到此结束，不能 claim。完整模式等主控用本人看板确认选中该 receiver 后才能领取。
4. `executed.json` 分别报告执行回合、工具、文件及服务端报告回执。主控用独立看板读取最终任务状态，再结束 QA。控制目录只保存标识和核验结果。

QA 驱动先输出当前节点的固定名称。回环 HTTP 200 仅表示浏览器返回已被接收器处理。换码、重新初始化、成员核验、凭据保存、receiver 注册都分别检查，全部成功后才允许写 ready.json。

| 节点 | 已进入的操作 |
| --- | --- |
| credential_read / loopback_listener | 读取本地钥匙串或私有文件；打开临时回环监听 |
| initialize / browser_helper / browser_callback | 初始发现及客户端注册；启动 helper；等浏览器回调 |
| code_exchange / authenticated_initialize | PKCE 换码；用签发的 bearer 新建 SDK 连接 |
| member_verification / credential_storage | whoami 比对预期成员；保存本次授权 |
| cloister_inbox / codex_adapter_init / ready_receipt | 带专属 proof 注册 receiver；连接并核对绑定会话；写 ready.json |

失败只报固定枚举，例如 `code_exchange / invalid_grant`、`authenticated_initialize / http_5xx`、`cloister_inbox / tool_rejected`、`codex_adapter_init / adapter_disconnected`。控制目录的 failure.json 只含 stage 和 reason。开始新一轮前留存并移走上轮的控制回执。SDK 和系统返回的原始错误文本不进入输出。
