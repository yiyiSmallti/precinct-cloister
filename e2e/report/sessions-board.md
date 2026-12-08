# 看板上的会话（ADR 0013 S3）：Issue 的「会话」一节、「会话」页签、「我的会话」、会话视图与检索

运行于 2026-12-08T08:44:08.996Z · 结果：**通过** · 12/12 步

| # | 步骤 | 结果 | 耗时 ms |
| --- | --- | --- | --- |
| 1 | project 账单 (owner 王五; members 张三, 李四) with an Issue for 张三, made through the project API; 赵六 is in no project | 通过 | 1696 |
| 2 | the plugin path writes four sessions: 张三's on the Issue (ten events: messages, a tool call, a failed one, an approval, a diff, a PR, a summary), 张三's and 赵六's and 李四's on no project | 通过 | 49 |
| 3 | 李四 (same project) opens the Issue: its 「会话」 section lists 张三's session on it, with 张三, the executor, 已完成 and the PR | 通过 | 1365 |
| 4 | 李四's 「会话」 page: 张三's session on the shared Issue (under 账单) and 李四's own (under 未挂项目); not 张三's or 赵六's sessions that hang on no project | 通过 | 606 |
| 5 | search by a two-character Chinese name finds it: 「张三」 (the member) and 「王芳」 (in a message) both find 张三's session on the Issue, and only it; 「发票」, in 张三's session on no project, finds nothing for 李四 | 通过 | 1959 |
| 6 | 李四 opening the address of 张三's session on no project gets 「没有权限查看这个会话」 and nothing of it; the refusal is audited session.read denied | 通过 | 692 |
| 7 | the session view reads as a conversation: manifest on top (张三, claude-code, 已完成, the Issue), all ten events, tool calls folded under their names (the failed one marked), the approval 允许, the PR link, the summary beside | 通过 | 678 |
| 8 | the diff shows its added and removed lines (headers dropped) and the masked lines as masked: the removed token line carries a 密钥 mark, an added line a 手机号 mark | 通过 | 1 |
| 9 | placeholders show as marks that say what was hidden, never as raw text: {{PHONE_…}} in the message and the diff, {{SECRET_…}} in a tool result and the diff, «secret:BILLING_TOKEN» in a tool argument | 通过 | 0 |
| 10 | 张三's 「我的会话」: both of 张三's sessions, the one on the Issue and the one on no project; nobody else's (not 李四's, though 张三 shares a project with 李四) | 通过 | 654 |
| 11 | 赵六 (in no project) sees only their own session, and opening 张三's session on the Issue is refused | 通过 | 370 |
| 12 | 赵六 can hang their own session on 账单's Issue by its id and read the session, but the board does not hand them the project's name or the Issue's title | 通过 | 25 |

复现：`DATABASE_URL=postgres://<用户>@<主机>:<端口>/postgres npm run e2e:sessions-board`（该用户能 CREATE DATABASE；需要 Chrome 或 Chromium，可用 `CHROME_BIN` 指定）。

真实的 access、sync、project 与 bot host（子进程）、假企微、Postgres；会话按插件的方式用各成员设备的 org_token 写入 sync（清单、JSONL 段、结束），成员经企微登录看板，在无头 Chrome（DevTools 协议）里打开页面、断言 DOM 并截图。

截图：

- [sessions-board/1-issue-panel-lisi.png](sessions-board/1-issue-panel-lisi.png)
- [sessions-board/2-sessions-page-lisi.png](sessions-board/2-sessions-page-lisi.png)
- [sessions-board/3-search-zhangsan-lisi.png](sessions-board/3-search-zhangsan-lisi.png)
- [sessions-board/4-search-wangfang-lisi.png](sessions-board/4-search-wangfang-lisi.png)
- [sessions-board/5-other-session-refused-lisi.png](sessions-board/5-other-session-refused-lisi.png)
- [sessions-board/6-session-view-lisi.png](sessions-board/6-session-view-lisi.png)
- [sessions-board/7-my-sessions-zhangsan.png](sessions-board/7-my-sessions-zhangsan.png)
