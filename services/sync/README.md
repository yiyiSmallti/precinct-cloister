# services/sync

Cloister 同步与租约（SPEC 3.2，里程碑 M2）：内容寻址 blob、工作区修订（文件清单）、会话 JSONL 追加流、bot 工作区 SQLite 记录级变更流，以及单写者租约（转移、续租、过期、强制回收，generation 栅栏）。接口见 [`contracts/v1/api.md`](../../contracts/v1/api.md) 的"同步"和"租约"两节，请求按 contracts v1 校验。

## 运行

```sh
npm install                      # 仓库根目录，Node ≥ 22.18
DATABASE_URL=postgres://... CLOISTER_BLOB_DIR=/var/lib/cloister/blobs \
CLOISTER_SIGNING_PUBLIC_KEY="$(cat signing_pub.pem)" npm run sync
```

与 access 共用一个 Postgres 库：启动时先执行 access 的迁移（幂等，两个服务谁先起谁执行），再执行本服务的 `migrations/`。单机部署见 [`deploy/compose`](../../deploy/compose/README.md)。

| 变量 | 说明 |
| --- | --- |
| `DATABASE_URL` | Postgres（与 access 同库） |
| `CLOISTER_ORG_ID` | 组织 id，须与 org_token 一致 |
| `CLOISTER_SIGNING_PUBLIC_KEY` / `CLOISTER_SIGNING_PUBLIC_KEY_FILE` | 校验 org_token 的 Ed25519 公钥（SPKI PEM）；也可给 access 的私钥（`CLOISTER_SIGNING_KEY[_FILE]`），只取公钥部分 |
| `CLOISTER_BLOB_DIR` | blob 与分段的存放目录 |
| `CLOISTER_BLOB_MAX_BYTES` | 单个 blob 上限，默认 256 MiB |
| `CLOISTER_LEASE_TTL_S` | acquire 不带 ttl_s 时的租约时长，默认 1800 |
| `CLOISTER_SERVICE_TOKEN` | 可选。Cloister 内部服务（orchestrator）的令牌：带 `X-Cloister-On-Behalf-Of: <org_user_id>` 头代用户读写，调用方不是设备，所以不能 reclaim。没有 `CLOISTER_SESSIONS_KEY` 时，会话脱敏密钥由它派生 |
| `CLOISTER_ADMIN_TOKEN` | 可选。与 access 同值的管理员令牌：删除会话（`DELETE /v1/sessions/{id}`）、读任何会话。不配就没有这两项 |
| `CLOISTER_ORG_ADMINS` | 可选。组织管理员账号，与 access 同值；设了就只有这些账号凭管理员角色读全部会话。说明见 [access](../access/README.md#运行) |
| `CLOISTER_SESSIONS_KEY` / `CLOISTER_SESSIONS_KEY_FILE` | 可选。会话仓库的根密钥（base64，≥ 32 字节），组织会话脱敏密钥由它派生；不配时依次用服务令牌、签名私钥派生，都没有则会话仓库关闭（`/v1/sessions…` 404，启动日志写明）。换了来源，`key_id` 随之变 |
| `CLOISTER_SESSIONS_NER_ADDR` | 可选。Gatehouse `gatehouse.plugin.v1.Detector` gRPC 服务的 `host:port`（明文），配了且策略 `sessions.ner: auto` 时落盘前做服务端 NER |
| `CLOISTER_SESSIONS_NER_TIMEOUT_MS` | 每次 Detect 调用的超时，默认 5000 |

## 设计要点

- 命名空间：所有对象属于 org_token 里的 org_user_id。blob 按 sha256 只存一份，但一个用户只能读、引用自己上传过的 blob；上传时总会重新计算摘要，只知道哈希拿不到内容，也探测不到别人有没有这份内容。
- 栅栏：修订提交、流追加都在一个事务里 `SELECT … FOR UPDATE` 锁住租约行并核对 lease_token，所以被转移、回收或过期的旧持有者写不进去，哪怕请求是在失去租约前发出的。租约放 Postgres 而不是 Redis，就是为了让核对和写入同事务。
- 租约：acquire 只能给调用设备自己；transfer 由当前持有者发起，目标设备须是本人已批准设备；reclaim 是用户强制切换（写审计，带原因），由本人的设备发起；例外是 bothost 用服务令牌代成员把 `bot:<user>` 回收给云端实例（成员在企微上点"切回云端"），别的资源或别的目标一律 403；每次换手 generation +1。`lease.changed` 经 access 的设备事件流推给本人所有已批准设备，持有设备那一份带 lease_token。
- 修订：parent 必须是最新修订，否则 409 `revision_conflict`（带 current）；引用的 blob 必须已上传。作者与租约 generation 写进修订。
- 会话流：按 offset 追加，offset 必须等于当前长度（409 `offset_conflict`），每段 1 字节到 4 MiB；读取可从任意 offset 开始。
- bot 变更流：服务端分配每用户严格递增的 seq（客户端给的 seq 被忽略）。持有 `bot:<自己>` 租约时全部接受；非持有者（例如离线期间被强制切走 bot 的设备）只接受历史表（trigger、decision、memory）的新增，按并集合并；其余改动，包括 effect 和 outbox（这两张表记的是“谁在跑 bot 谁去做”的事，不能交给现在跑 bot 的一方再做一遍），原样退回到 `conflicts`，每条附上变更流里这条记录的最新版本 `current`（`{seq, op, row?}`，没有这条记录时为 null），写入方据此把自己的副本恢复成变更流的样子，并告诉成员哪些没有采用。成员退出组织后，bothost 用服务令牌调 `DELETE /v1/sync/bot` 删掉他的变更流与 `bot:` 租约（设备调用是 403），写审计 `memory.destroy`（会话日志一并删除）。之后变更流的 seq 从 1 重新开始，所以部署了 watchdog 时，同一事务里也删掉 watchdog 从这条流投影出的游标、Ticket 和待处理的提醒（拿 watchdog 投影用的同一把锁）。变更流的写入在拿到资源锁之后会再核对一次成员没有退出、设备仍是已批准，所以退出前已通过鉴权的请求写不回已销毁的内容。
- bot 会话日志（API 1.6.0）：成员 bot 主 Session 的会话事件，每个用户一份、只能在末尾接着写（表 `bot_log`，事件按 seq 存原文，不转 jsonb：jsonb 不收 `\u0000`，原文能逐字节读回）。`POST /v1/sync/bot/log {lease_token, offset, events}` 只收 `bot:<自己>` 租约持有者的写入（否则 409 `lease_conflict`），`offset` 必须等于日志现在的长度（否则 409 `offset_conflict`，`current` 为 `{length}`，什么也不写），每个事件的 `seq` 必须是 `offset` 起连续的（否则 400）。冲突时以持有租约的一方为准：bot 被强制切回云端后，设备再推上来的不收，设备下次启动时接过日志。`GET /v1/sync/bot/log?offset=&limit=` 从 `offset` 起按页读（默认 200 条，最多 1000 条，每页约 1 MiB，至少一条），带日志长度，在一个可重复读事务里读。
- 会话仓库（ADR 0013，API 1.10.0，`src/sessions.ts`）：组织工作区里的会话由跑它的设备上传，清单进 `sessions`，事件按段（按事件条数计 offset，`segment_id` 幂等）存进 blob 存储、登记在 `session_segments`，检索文本进 `session_text`（有 `pg_trgm` 时建三元组索引，没有就是不走索引的 `ILIKE`），附件引用进 `session_artifacts`。第一次写入的成员与设备是唯一写入方。读取按 ADR 第 7 节的权限过滤，读别人的会话写审计 `session.read`。服务端 NER 见 `src/ner.ts`（proto 抄自 precinct-gatehouse `plugin/proto/gatehousev1/detector.proto`）。保留清理每天一次（启动 5 分钟后第一次），按 `sessions.retention_days` 把结束过久的会话清成存根，删掉没有别处引用的字节；服务令牌可以 `POST /internal/v1/sync/sessions/retention {now?}` 立即跑一次。协议细节见 api.md「会话仓库」。
- 存储：blob 与分段首期写本地目录（`src/blobs.ts`，临时文件边写边算摘要，校验通过后原子改名到位）。接 MinIO/S3 只需换 `BlobStore` 实现。

## 测试

`npm run e2e:sync`（需要 `DATABASE_URL` 指向可建库的 Postgres）：真实 access + sync + 假企微，两台设备之间转移租约、旧令牌被栅栏挡住、过期与强制回收、bot 变更流合并与冲突、跨用户隔离、吊销后拒绝。报告写到 `e2e/report/sync.md`。

`npm run e2e:sessions`（同样需要 `DATABASE_URL`）：真实 access + sync + 假企微 + 替身 Detector gRPC，验收会话仓库（ADR 0013 S2）：写入方锁定、409 带段信息、`segment_id` 幂等、seq 不连续 400、按权限读与审计、`visibility: self`、成员离开、保留清理（30 天与 0 天）、NER 打开与关闭。报告写到 `e2e/report/sessions.md`。

## M7 项目工作区接口

项目服务在创建项目的事务中注册 `org_workspaces` 行，`org_user_id = 'project:' || project_id`。项目成员通过 `/v1/sync/projects/:project/workspaces/:ws/revisions/:n` 读正式版本，通过同一路径加 `/file?path=...` 读该版本的文件。`:n` 可用正式版本号或 `latest`。

项目内部接口使用服务 bearer。路径前缀为 `/internal/v1/sync/projects/:project/workspaces/:ws/proposals`。创建待定版本使用 `POST`，参数为 `{issue_id, task_id, assignment_id, run, round, parent, entries}`。`task_id` 是 Go orchestrator 实际启动的 task，`assignment_id` 是引擎 Assignment，`run` 是 task 的沙盒运行编号，`round` 是该 Issue 的交付轮次。保留 `round=0` 给 worker 自然结束时的归档。响应包含 `proposal_id`、完整身份、`parent`、`state` 和 `revision`。待定版本的编号与正式版本编号独立。

结构化文件交付使用 `report_seq` 查找 Go 保存的不可变 manifest，响应带 `report_seq` 和 `report_capture_id`。同一报告只能绑定一个交付轮次。

`GET .../proposals/:proposal/diff?issue_id=...&task_id=...&assignment_id=...&run=...&round=...` 返回基线及待定版本的文件差异，可附加 `path` 查看单个文件。使用 `GET .../proposals/:proposal/file` 并附加 `path`、`side=before|after` 下载对应版本的文件。审阅 API 应先验证调用者项目成员身份和交付单权限，再用交付单存储的完整身份发起内部读取。

项目服务在锁定当前 Issue 和 Delivery 并校验当前 generation、ticket、task、assignment、run 和 round 后，使用同一个 PostgreSQL 事务执行 `SELECT * FROM sync_promote_project_revision(project_id, workspace_id, issue_id, task_id, assignment_id, run, round, proposal_id)`。返回列为 `status`（`promoted | conflict | stale | not_found`）、`revision`、`current_revision`。成功时同一事务写 Issue 完成事件。`conflict` 时使用返回的 `current_revision` 回报基线变动。交付 round 从 1 开始，重复提升同一正式 proposal 返回原正式版本。项目关闭时可在同一事务执行 `SELECT sync_discard_project_proposals(project_id, workspace_id, issue_id)` 清理未提升内容并保留防重放记录。

验证运行 `node services/sync/e2e/project-revisions.ts`，需要可创建临时数据库的 `DATABASE_URL`。可用 `CLOISTER_E2E_REPORT` 指定 JSON 结果输出路径。
