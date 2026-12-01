# C9 文件 Issue 端到端验收

运行于 2026-12-01T07:56:51.388Z · **通过** · 18/18 步

真实进程为 Project、Access、Sync 和 Bothost，使用独立 PostgreSQL 临时库及真实的 Sync blob、变更流、待定 revision、写回和数据库约束。
企微为本地 HTTP 替身。Router、总 Bot 引擎与 Worker 由 harness 驱动，走 bothost 的 daily RPC；真实 bothost 把任务交给 fake-orch 进程内替身，后者写入真实 tasks 表。基线冲突后，真实 Project 经内部 HTTP 驱动编排器替身在原会话从最新版本开启新 run。文件字节经 Sync 上传。实际容器内执行和模型行为未运行。

运行命令为 `DATABASE_URL=<隔离 PostgreSQL URL> node e2e/c9.ts`。

证据见同目录 `c9-evidence.json`，包括实际 API 看板、Issue 时间线、交付差异和 PostgreSQL revision 清单。

| 步骤 | 结果 | 耗时 ms |
| --- | --- | --- |
| 启动隔离的 Project、Access、Sync、Bothost 和临时 PostgreSQL 数据库 | 通过 | 2918 |
| 三个真实设备令牌登记完成，成员 Bot 与总 Bot 的引擎替身已握手 | 通过 | 539 |
| 成员建项目和 Issue，Project 经真实 bothost 投递显式请求，Router 替身接受 | 通过 | 553 |
| Worker 在同一 Ticket 上报告进行中、等人和受阻，评论经 bothost 到同一线程 | 通过 | 1779 |
| 先收到 ready，待定 revision 尚未出现时保持进行中；后到 proposal 使交付进入评审 | 通过 | 3592 |
| 重复 ready 经过新 Sync 序号重放，只保留原交付和时间线 | 通过 | 252 |
| 组织成员无项目权限时看不到项目，不能新建、评论、审批或被指派 | 通过 | 46 |
| 负责人要求修改后原 Ticket 继续，第二轮到达时拒绝旧轮审批和旧 ready 重放 | 通过 | 1534 |
| 批准第二轮，真实 Sync 写回文件并经 bothost 发送 thread.closed merged | 通过 | 491 |
| 看板变更和通知进入设备事件日志，评审、修改、完成消息送达模拟企微 | 通过 | 92 |
| Router 不接时 Issue 回到待分派且记录原因，人工可关闭 | 通过 | 804 |
| 总 Bot 的真实 Decision 可建提议；只有成员确认后才投递，重复确认不会新派 | 通过 | 532 |
| 待审交付保持基线；另一张免评审文件 Issue 自动写回并前移基线 | 通过 | 2969 |
| 批准旧基线交付触发冲突，最新版本不变；同 Ticket 基于新版本返工后写回 | 通过 | 1215 |
| 人工拒绝交付会结束 Ticket，关闭 Issue，并保留正式工作区版本 | 通过 | 2299 |
| 重新指派结束旧 Ticket；旧代的迟到 ready 无法影响新 Ticket | 通过 | 2029 |
| 导出实际看板、Issue 时间线和 PostgreSQL revision 清单 | 通过 | 295 |
| 关闭服务并释放本轮临时 PostgreSQL 数据库 | 通过 | 2287 |
