# Workbench CI/CD Agent

Agent 使用 Python 3.9+ 标准库，在 Linux CI 或 CD 节点读取一个 Gitea 仓库的本机状态。连廊 Project 校验成员、仓库绑定和重试权限，代理只接收 Project 的服务 Bearer 与重试审计使用的 actor ID。每个 Agent 实例使用独立密钥文件。进程默认监听回环地址，跨主机时用内网 HTTPS 反向代理转发至该监听地址。

## 启动

以下示例从 Cloister 工作树根目录执行。工作台的绑定是 `rc001/gxqt-fdyworkbench`，实例配置中的 Gitea 仓库 ID 为 `2`。

为每个实例各生成一个只允许服务账号读取的文件，并将同一实例的密钥以只读文件提供给 Project。以下命令在该节点服务账号可写的目录生成新文件，已有文件会保留。

```sh
(umask 077; set -C; python3 -c 'import secrets; print(secrets.token_hex(32))' > workbench-ci-agent.token)
```

CI 节点启动命令

```sh
python3 -B deploy/ci-agent/agent.py \
  --repo-id 2 --repo rc001/gxqt-fdyworkbench \
  --token-file /path/to/workbench-ci-agent.token \
  --ci-root /srv/workbench-ci --artifact-name fdyworkbench.war --runner-unit workbench-ci.service \
  --bind 127.0.0.1 --port 18110
```

CD 节点使用自己独立生成的密钥

```sh
python3 -B deploy/ci-agent/agent.py \
  --repo-id 2 --repo rc001/gxqt-fdyworkbench \
  --token-file /path/to/workbench-cd-agent.token \
  --cd-state-dir /srv/workbench-cd/state --environment production \
  --bind 127.0.0.1 --port 18111
```

同一主机可在单个实例同时指定 CI 和 CD 参数。Agent 进程需要读取 SQLite 及其现有 WAL/SHM 文件、日志和部署回执的权限。SQLite 以只读模式打开。CI/CD 数据目录可由操作系统或容器以只读方式提供。密钥由进程启动时读入，轮换后重启对应实例，并同步更新 Project 读到的密钥。

Project 本机构建联测可用以下 `CLOISTER_CI_SOURCES_FILE` 内容，`token_file` 路径以 Project 进程的文件系统为准。跨节点时填写每个 Agent 的内网 HTTPS 代理地址。

```json
[
  {
    "id": "2",
    "repo": "rc001/gxqt-fdyworkbench",
    "ci": {"url": "http://127.0.0.1:18110", "token_file": "/absolute/path/ci.token"},
    "cd": [{"url": "http://127.0.0.1:18111", "token_file": "/absolute/path/cd.token"}]
  }
]
```

## 接口与数据来源

| 请求 | 成功响应 |
| --- | --- |
| `GET /v1/repos/:id/status` | `{repo,id,can_retry,runners,queue,artifacts,deployments,logs}` |
| `GET /v1/repos/:id/builds/:kind/:sha/log` | `{repo,id,text,truncated}` |
| `POST /v1/repos/:id/builds/:kind/:sha/retry`，JSON `{request_id,actor}` | `{repo,id,status}` |

`repo` 与 `id` 都是字符串，每次请求只匹配实例配置的仓库上游 ID。路径中的 `kind` 只接受小写的 `main` 或 `pr`，SHA 必须是 40 或 64 位小写十六进制。省略类型的旧路径返回 `404`。错误响应为 `{error}`，认证失败为 `401`。状态和日志响应禁用缓存。

- `runners` 来自启动时通过 `--runner-unit` 明确列出的 systemd 服务，最多四个。Agent 逐个运行 `systemctl --system show`，只读 `LoadState`、`ActiveState` 和 `StateChangeTimestamp`。时间按 UTC 输出，systemd 未记录时间时字段为空。服务缺失时返回 `not-found`，查询不可用时返回 `unavailable`。
- `artifacts` 从 `<ci-root>/state/results.sqlite` 的 `builds` 表读取 `sha`、`war_sha256`、`war_size` 和 `completed_at`，返回最新 50 组实际摘要和大小。默认显示产物类型 WAR，通过 `--artifact-name` 指定展示名。接口提供产物元数据。
- `deployments` 从 CD 状态目录的 `current.json` 和与回执 tag 匹配的 `<tag>.json` 读取。每个 tag 取最近完成的回执，时间相同时优先 current，最多返回 50 条。响应版本来自 `tag`，状态来自 `phase`，更新时间来自 `finished_at`。
- `logs` 表示该实例的 CI 日志目录已存在。只读取路径中指定的 `logs/<kind>-<sha>.log`，同一 SHA 的两种日志相互独立。首次构建还没有写入 SQLite 结果时，只要该日志文件已经生成，就可以读取。日志目录或构建日志缺失时返回 `404`。日志读取尾部，默认最多 64 KiB UTF-8 文本，`--log-bytes` 上限 256 KiB。Agent 会舍弃截断点上的不完整行，掩盖认证头、Cookie、常见密码和令牌字段（包括 `TOKEN`、`GITEA_TOKEN` 和带环境前缀的同类变量）、带凭据的 URL 与私钥块。对大文件，Agent 分块扫描尾部窗口之前的私钥边界，处理起始行已被截断的私钥块。构建脚本应在写日志前遮盖业务自定义格式的机密。
- `queue` 列出当前 Agent 实际持久化的最多 50 个待处理或正在处理的重试。SQLite 构建记录只有 kind，可作为 `ref` 显示为 `main` 或 `pr`。

## 可选重试

只有 CI 实例可以启用重试。给该实例的启动命令加上以下参数，并在 Project 对应的 `ci` 配置中设置 `"retry": true`。

```sh
--retry-state-dir /var/lib/cloister-ci-agent/retry \
--retry-command /absolute/path/to/approved-local-rebuild
```

重建适配器由节点操作者选定。Agent 启动固定的绝对路径程序，先传启动时重复配置的 `--retry-arg=VALUE`，再传两个位置参数 `kind sha`。工作目录为私有的重试状态目录，环境只含固定 `PATH` 和 `LANG`。适配器退出码为零时记为 `succeeded`，其它退出码和超时记为 `failed`。超时默认 1800 秒，可用 `--retry-timeout` 调整。适配器自行记录必要构建日志并等待本次重建完成。

每个实例通过私有 SQLite 记录请求，并串行启动重建。新请求必须在构建库中匹配完整的 `(kind, sha)` 记录，缺少记录返回 `404`。入队和执行前都检查该记录。同一 SHA 的 `main` 和 `pr` 共用一个活跃名额，任一类型排队或运行期间，使用新 UUID 重跑该 SHA 返回 `409`。

同一请求 UUID 绑定 `kind`、`sha` 和 `actor`，更改任一项返回 `409`。调用方应保留 UUID，向原路径重复提交相同请求体查询进度。排队和运行返回 `202`，终态返回 `200`，响应中的 `status` 为 `succeeded`、`failed` 或 `interrupted`。重复查询已记录的终态不会再次执行。状态接口的 `queue` 只显示活跃请求。

进程重启可继续执行尚未领取的请求。之前已经领取的请求记为 `interrupted`，避免重复启动过同一次重建。重试状态目录应由固定仓库的单个实例独占并随进程重启保留。

## 隔离联测与验收

在仓库根目录执行与 GitHub Actions 相同的验收命令。脚本在私有临时目录动态创建 SQLite 数据库、同一 SHA 的两种构建记录和日志，启动真实 Python Agent 并通过随机回环端口调用 HTTP 接口。验收使用隔离回调，检查六个并发请求只执行一次、同 SHA 跨类型互斥、首次构建日志、令牌脱敏和重启后的三种终态。结束时清理临时数据。工作流把 JSON 报告保存为 `ci-agent-acceptance` 工件。

```sh
python3 -B deploy/ci-agent/e2e.py isolated
```

### 使用已有工作台快照联测

`fixtures/workbench-cd/v2.0.0.json` 是本机既有验收记录的最小投影。tag、提交、摘要、完成时间取自 `outputs/workbench-cd-v2.0.0.json`，healthy 取自 `outputs/workbench-public-cd-v2.0.1-verification.json` 对 v2.0.0 生产实例的探测。fixture 只包含代理消费的回执字段。

以下命令创建隔离节点的数据目录和两份新密钥，默认可直接启动 CD。若要同时联测 CI，将 `--ci-root` 指向允许用于联测的真实工作台数据目录或已导出的副本，并可通过 `--sha` 指定其中已存在且有日志的构建。工具通过 SQLite backup API 读取一致快照，再从对应日志保留已脱敏的尾部。快照及密钥留在私有临时目录。

```sh
AGENT_DIR="$PWD/deploy/ci-agent"
FIXTURE="$(mktemp -d "${TMPDIR:-/tmp}/cloister-ci-fixture.XXXXXX")"
python3 -B "$AGENT_DIR/e2e.py" prepare "$FIXTURE"
# 要准备 CI 和 CD，请在一个新的空 FIXTURE 目录中改用
# python3 -B "$AGENT_DIR/e2e.py" prepare "$FIXTURE" --ci-root /path/to/workbench-ci-snapshot
```

启动 CD fixture 节点，并在具备 CI 快照时从另一终端启动 CI fixture 节点。两终端使用相同的 `AGENT_DIR` 和 `FIXTURE` 目录变量。

```sh
python3 -B "$AGENT_DIR/agent.py" --repo-id 2 --repo rc001/gxqt-fdyworkbench \
  --token-file "$FIXTURE/cd.token" --cd-state-dir "$FIXTURE/cd" \
  --environment production --port 18111
```

```sh
python3 -B "$AGENT_DIR/agent.py" --repo-id 2 --repo rc001/gxqt-fdyworkbench \
  --token-file "$FIXTURE/ci.token" --ci-root "$FIXTURE/ci" --port 18110
```

如需在联测 CI 节点验收重试，在上述 CI 命令后加以下参数。这个固定回调只将实际收到的参数写入隔离目录，便于核对 Project 重试行为。

```sh
--retry-state-dir "$FIXTURE/retry" --retry-command "$(command -v python3)" \
--retry-arg=-B --retry-arg="$AGENT_DIR/e2e.py" --retry-arg=record --retry-arg="$FIXTURE/retry-calls"
```

独立 HTTP 验收会启动并关闭自己的随机回环端口节点，输出可留存的 JSON。准备 CI 快照后，验收覆盖构建日志、产物、跨截断脱敏、并发幂等、进程重启和日志目录缺失。若在可读取实际 systemd 状态的 CI 节点运行，可给验收增加 `--runner-unit workbench-ci.service`。

```sh
python3 -B "$AGENT_DIR/e2e.py" verify "$FIXTURE" > "$FIXTURE/acceptance.json"
```
