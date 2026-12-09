# Cloister

Precinct 系列 · 组织云平台：接入层、bot 宿主、云沙盒编排、组织层、企业微信通道、watchdog。TS 为主，沙盒编排 Go。

## 定位

机构院内的回廊：全部由客户自部署，运行在客户机房或客户控制的云账号里。厂商不运营任何业务服务端。

组成：

- 接入层：企业微信登录与加入组织、设备注册、令牌与工作区密钥下发、策略下发、同步存储、通讯录同步。
- bot 宿主服务（TS，多租户，不含模型调用、不含编排引擎）：Source 适配（客户端、企微、成员间投递、任务事件、日程、组织级 Sources）、程序化过滤、每用户的 bot 实例注册与租约、主力环境切换、唤醒与交付（云端 daily 回合进程 / 转发到用户设备）、Outbox 补发、总 bot 实例。编排引擎本身是 Dovetail 的 dsh bundle `daily-tools`（改造 deepseek-ai/dsh-superagent-prototype），跑在每用户的 daily 回合进程内，状态在该用户 bot 工作区的 SQLite。
- watchdog：独立进程，监控 Ticket 停滞、沙盒任务打转、宿主与网关健康，可暂停 Ticket 并以 Trigger 告知 Router。
- 云沙盒编排：以同步副本为工作区的任务全生命周期（创建、运行、暂停成快照、恢复、结束），单写者租约，`daily` 档位承载云端日常 bot 回合。
- 组织层：目录、策略、bot 间投递、组织知识、审计。
- 企业微信通道：与日常 bot 的完整对话、推送、确认/拒绝落账。

## 对外接口

版本化 HTTP API 与事件流。TaskSpec、事件、策略等契约以 schema 在本仓库发布并版本化。

Cloister 需要的客户端行为（Alcove connector）与网关行为（Gatehouse 插件）不在本仓库，由 [Dovetail](https://github.com/yiyiSmallti/precinct-dovetail) 实现。

## 与系列其它项目的关系

只通过插件和线协议关联，不共享代码库。总览与架构文档见 [Charter](https://github.com/yiyiSmallti/precinct-charter)。

## 文档

- [连接自己的 Gitea、配置成员和仓库权限](docs/instance-configuration.md)
- [首期 PRD](docs/PRD.md)
- [首期执行 Spec](docs/SPEC.md)
- [contracts v1](contracts/README.md)（JSON Schema + [API 表](contracts/v1/api.md)）
- [假端点](fake/README.md)
- [接入层 services/access](services/access/README.md)（验收 C1：`npm run e2e:c1`）
- [项目、Issue 与交付评审 services/project](services/project/README.md)（C9 文件流转、C10 Gitea）
- [同步 services/sync](services/sync/README.md)、[bot 宿主 services/bothost](services/bothost/README.md)、[沙盒编排 services/orchestrator](services/orchestrator/README.md)、[watchdog services/watchdog](services/watchdog/README.md)

## 状态

首期开发中。已有：接入层、同步与租约、沙盒编排、bot 宿主（含企微单聊通道、总 bot、退出组织的云端数据处理）、watchdog，以及 C1–C8 的验收脚本（`npm run e2e:<名>`，报告写到 `e2e/report/`）。C3、C5、云端回合进程和 C7 的真实沙盒版本需要 root 与 containerd，在 CI 里跑；其余只要 Postgres。`npm run e2e:confirm` 验"改设置要人点一下确认"里宿主这一侧（只要 Postgres）。`npm run e2e:c6-engine` 与 `npm run e2e:confirm-engine` 是真实引擎版（总 bot 观察群消息；成员让 bot 改设置、点了确认才生效）：要一个 precinct-dovetail 的检出（`DOVETAIL_DIR`，默认 `../precinct-dovetail`）以及 go、pnpm、npm，CI 里是单独的 `c6-engine` job，用一把只读 deploy key 检出 precinct-dovetail。别的仓库要对真实的 access、sync、bothost 跑自己的端到端时，用 `node e2e/serve.ts <变量文件>` 把这套环境常驻起来（编排器是替身，不需要 containerd）：precinct-dovetail 的 `e2e/d4-org-plugin.sh` 就是这样跑 cloister 插件的；`npm run e2e:serve-check` 验它起得来、变量齐全、停得干净。还没有：控制台前端与登录、策略三级合并、企微通讯录同步、组织知识、bot 工作区从云端回合进程到 sync 的复制、Helm。许可：商业许可，源码随私有化部署交付签约客户；正式许可文本待定（见 LICENSE）。
