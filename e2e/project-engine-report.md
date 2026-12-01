# 真实 Dovetail 引擎跨仓验收

运行于 2026-12-01T07:58:17.016Z · **通过** · 8/8 步

引擎运行方式为 本机 dsh + 真实 @precinct/daily 包。Project、Access、Bothost、Sync、PostgreSQL 和 answer 的 dsh Worker 均为真实运行。企微和模型使用本地替身，file 的编排器和 Worker 使用替身。

| 验证步骤 | 结果 | 耗时 ms |
| --- | --- | --- |
| 启动真实 Project、Access、Sync、Bothost 和独立 PostgreSQL 临时库 | 通过 | 1702 |
| 成员经 org_token HTTP 新建需要评审的 answer Issue，真实 Bothost 请求负责人的 daily runner | 通过 | 434 |
| 真实 Dovetail 引擎握手，接收成员提交的 answer Issue | 通过 | 3849 |
| 真实本机 dsh Worker 调用 orchestrator_report，Project 投影出待评审的答案和来源 | 通过 | 636 |
| 非创建人用 org_token 审批，真实 Project 完成 Issue，真实引擎关闭并复制同一 Ticket | 通过 | 418 |
| 单独创建 file Issue，真实引擎经 task.launch 进入宿主任务路径 | 通过 | 6976 |
| file 的 Worker 替身上报进度，真实 Bothost 转发给引擎，Project 看板显示进行中 | 通过 | 329 |
| 关闭引擎与临时服务，并释放本轮 PostgreSQL 数据库 | 通过 | 209 |

从 Cloister 工作树根目录运行以下命令。

```sh
DATABASE_URL='<隔离 PG URL>' DOVETAIL_DIR=../precinct-dovetail node e2e/project-engine.ts
```

同目录 JSON 记录实际 JSON-RPC、模型工具调用、两类 Issue 的看板，以及引擎复制的 answer Ticket。
