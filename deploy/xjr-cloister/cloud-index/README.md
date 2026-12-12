# 云端 Index 的 Issue 审核

此目录适用于 xjr 站点的独立 Node 运行器。发布 Bothost 容器不会替换沙盒根文件系统里的 daily-engine.js。插件市场的 Daily 也只更新客户端。

在仓库根目录运行 `node --test deploy/xjr-cloister/cloud-index/issue-review.test.mjs`。测试使用实际的连廊消息、同步和派单协议，以固定模型回复验证重启后的审批、退回和撤销。

在编排服务所在的虚拟机上，将 install.py 和 issue-review.cjs 放进同一个部署目录。执行 `python3 -I install.py`。脚本仅接受核对过的原始版本，备份到 /srv/cloister/rollback，使用沙盒的 Node 检查语法后替换入口。新启动的进程加载补丁，已运行的进程在空闲退出前仍使用原版。重建沙盒根文件系统时需要重新核对并打包。

方案生成使用该成员现有的沙盒网关，不提供工具。审批由 Bothost 的 plan.update 传入，开工请求带原始派单和固定 assignmentId，由 Bothost 校验当前负责人和派单代次。退回通过同步记录交给 Project 处理。验证时只给自己建立独立的测试单，核对提醒、方案、退回后的状态并关闭测试单。

如需回退，将本次备份的 daily-engine.js 先复制到原入口同目录的临时文件，再原子替换入口。先核对运行中的派单和未审核卡片，旧版无法处理方案操作。不要回滚业务数据库。
