# 运维手册：升级、回滚、排查成员

以[单机部署](../deploy/compose/README.md)为例，命令都在服务器的 `deploy/compose` 目录执行。`<管理员令牌>` 是 `.env` 里的 `CLOISTER_ADMIN_TOKEN`，`<入口>` 是 `CLOISTER_PUBLIC_URL`。

## 升级服务端

1. **备份数据库**。服务回滚不会把数据库改回去，回滚只能靠这份备份。

   ```sh
   docker compose exec -T postgres pg_dump -U cloister -Fc cloister > cloister-$(date +%Y%m%d-%H%M).dump
   ```

   同步存储的文件在 `blobs` 卷里（`docker volume ls` 查实际卷名，默认是 `<目录名>_blobs`），一并备份更稳妥：

   ```sh
   docker run --rm -v compose_blobs:/data:ro -v "$PWD":/backup alpine tar czf /backup/blobs-$(date +%Y%m%d-%H%M).tgz -C /data .
   ```

2. **拉新版本**：在仓库目录 `git fetch`，再 `git checkout <要升级到的版本>`。先看这一版的更新说明里有没有要新增或改名的变量，有就补进 `.env`。
3. **重建并启动**：`docker compose up -d --build`（开了云端沙盒就加 `--profile cloud`）。
4. **检查**：
   - `curl -fsS <入口>/v1/health`，看返回的 `version`（接口版本）是不是新版本对应的值；
   - `docker compose ps`：`migrate` 以退出码 0 结束，其余服务 healthy 或 running；
   - `docker compose logs migrate access` 里没有迁移报错。

### 数据库迁移

迁移在启动时自动执行，不需要手动跑。`migrate` 先执行一次，各服务启动时也会各自执行自己的那部分。所有服务共用一张 `schema_migrations` 表，执行前都先拿同一把 Postgres advisory lock（`services/access/src/db.ts`），所以多个服务、多个副本同时启动也不会重复执行或互相踩到。迁移失败时对应服务起不来，日志里有出错的文件名。

### 回滚

旧版本不一定能用新版本迁移过的库，所以回滚要连数据库一起恢复。备份之后新写入的数据会丢失。

```sh
docker compose stop gateway access sync project bothost watchdog   # 开了云端沙盒的再加 orchestrator
docker compose exec -T postgres psql -U cloister -d postgres -c 'DROP DATABASE cloister' -c 'CREATE DATABASE cloister'
docker compose exec -T postgres pg_restore -U cloister -d cloister < cloister-<时间>.dump
git checkout <原来的版本>
docker compose up -d --build
```

同步文件按需要用备份的 tar 包恢复到 `blobs` 卷。

## 排查某个成员

所有地方都用成员的 `org_user_id` 检索。它就是成员在企微通讯录里的 userid（用邀请码加入的，是发邀请时写的 userid）。不确定时，先列设备找人：

```sh
curl -fsS -H "Authorization: Bearer <管理员令牌>" http://127.0.0.1:18086/v1/admin/devices
```

每台设备带 `org_user_id`、设备名、平台和状态（待批准、已批准、已撤销）。

### 组织审计

```sh
curl -fsS -H "Authorization: Bearer <管理员令牌>" \
  'http://127.0.0.1:18086/v1/admin/audit?actor=<org_user_id>&since=2026-12-01T00:00:00Z&limit=200'
```

按时间倒序返回这个成员的审计记录，`limit` 默认 200、最多 1000，还可以加 `action=` 只看某一类。记录里有：设备登记（含被拒）、审批、撤销，被策略拒绝的令牌领取（`result` 是 `denied`，`reason` 写原因），读别人会话，退出组织等；接了 Gatehouse 并开了它的审计上报时，还有每次模型调用（`origin` 为 `gateway`、`action` 为 `model.call`）。

### 模型用量（Gatehouse 控制台）

Gatehouse 以组织模式（`org`）运行时，控制台「统计分析」里的密钥就是成员：用量按 `org:<组织 id>/<org_user_id>` 归在一起，`<组织 id>` 是 `.env` 里的 `CLOISTER_ORG_ID`。在密钥筛选里选它，就能看到这个成员的模型调用量、出错和耗时。

### 会话

会话接口在 sync 上，经入口访问，用管理员令牌可以读全组织：

```sh
# 这个成员的会话清单，可加 since=、until=、status=、project=、issue= 等条件
curl -fsS -H "Authorization: Bearer <管理员令牌>" '<入口>/v1/sessions?member=<org_user_id>&limit=50'
# 某个会话的概况和事件
curl -fsS -H "Authorization: Bearer <管理员令牌>" '<入口>/v1/sessions/<会话 id>'
curl -fsS -H "Authorization: Bearer <管理员令牌>" '<入口>/v1/sessions/<会话 id>/events?limit=200'
```

管理员读别人的会话也会记一条 `session.read` 审计。

### 服务日志

```sh
docker compose logs --since 2h access sync project bothost watchdog | grep '<org_user_id>'
```

## 策略里几项的实际效果

组织策略由 access 下发给成员设备，并在服务端换取令牌时再核对一次。下面几项容易误解：

- `executors.local.enabled` 与 `workspaces.local_org_workspace.enabled`：
  - `executors.local.enabled: false` 是总开关：成员电脑上什么都不能跑，组织工作区的任务和本机的日常 bot 都换不到模型网关令牌（`/v1/access/gateway-token` 和 `/v1/access/bot-gateway-token` 都返回 403），已经发出的令牌在网关核验时也会被拒。
  - `workspaces.local_org_workspace.enabled: false` 只管组织工作区：成员电脑上不能在组织工作区里跑任务（`gateway-token` 返回 403），但日常 bot 仍可以在本机运行。
  - 两者都不影响云端沙盒里的任务。
- 策略里的 `redaction`（脱敏）和 `byo_api`（自带模型密钥）段目前在 Gatehouse 上不生效：服务端会把它们带给网关，但 Gatehouse 现在按自己本机的配置做脱敏，也不按策略放行自带密钥。要改脱敏规则，改 Gatehouse 的配置。
- 首期没有模型 token 预算：策略里没有这一项，网关也不按成员或部门限额，用量只记在审计和 Gatehouse 的统计里。
