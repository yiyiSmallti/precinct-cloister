# ADR 0013 S4 会话作为知识来源：Issue 完成后总 bot 从摘要起草带来源的待评审修订、无会话权限的评审人只见摘录、「提为知识」、会话不经评审不进知识

运行于 2026-12-08T09:07:53.715Z · 结果：**通过** · 24/24 步

| # | 步骤 | 结果 | 耗时 ms |
| --- | --- | --- | --- |
| 1 | the org bot's engine (the stand-in playing the model) attaches with knowledge.write | 通过 | 3896 |
| 2 | project 报价系统 (owner 张三, member 李四) with an answer Issue for 李四 that needs no review; 王五 may review knowledge but is in no project, nor is 赵六 | 通过 | 30 |
| 3 | 李四's device uploads the session that worked on the Issue (6 events, the summary at #5) and one on no project | 通过 | 78 |
| 4 | the Issue completes through the dispatch path: 李四's receiver claims it, reports, the answer is accepted without review | 通过 | 56 |
| 5 | the org bot hears of the completed Issue as a machine Trigger (human:false) carrying that Issue's session: its summary and where it sits (#5), and no other session | 通过 | 102 |
| 6 | what the org bot reads is the summary, not the events: no message or tool text from the session is in its Trigger | 通过 | 0 |
| 7 | the org bot's read of the Issue's sessions is audited (session.read) | 通过 | 2 |
| 8 | a source range the org bot could not have read (no summary in #1–#4) or past the session's end is refused, and nothing is written | 通过 | 14 |
| 9 | a summary longer than an excerpt holds (8000 characters) is cut with its beginning kept, not dropped | 通过 | 27 |
| 10 | Issue 完成后出现一条带来源的待评审修订: knowledge.write with sources gives a pending revision; the review queue shows it with one source | 通过 | 18 |
| 11 | 评审人无会话权限时只见摘录: 王五 (knowledge.review, not in the project) sees the excerpt — the summary as stored, the secret still a mark — and no session address | 通过 | 15 |
| 12 | …and opening the session itself is refused (403) and audited as denied | 通过 | 0 |
| 13 | 张三 (project owner, may read the session) sees the same excerpt and gets the session to open | 通过 | 4 |
| 14 | 会话不经评审不会出现在知识里 (1): while the revision is pending, knowledge has no entry at all | 通过 | 1 |
| 15 | on the 知识 tab 王五 sees 「来源：1 段会话」 and the excerpt, marked 「只能看摘录」, with no link to the session | 通过 | 5311 |
| 16 | 张三 sees the same source as a link to the session | 通过 | 850 |
| 17 | 李四 picks #2–#3 in the session view (clicking their numbers), names 「faq/样品」 and sends it: 「已交给总 bot」 | 通过 | 1409 |
| 18 | the org bot hears the suggestion as a machine Trigger with the excerpt of exactly #2–#3 (the message and the tool call), and 李四's note | 通过 | 0 |
| 19 | 赵六, who may not read the session, cannot suggest from it: 403, audited as a denied read, no Trigger | 通过 | 27 |
| 20 | 会话不经评审不会出现在知识里 (2): a suggestion is not knowledge either | 通过 | 2 |
| 21 | the org bot drafts from the suggestion; the reviewer without the session again sees only the excerpt, the member's range as it was picked | 通过 | 34 |
| 22 | 会话不经评审不会出现在知识里 (3): 王五 rejects the suggestion's revision and knowledge still has nothing | 通过 | 24 |
| 23 | only after 王五 approves does the reviewed revision become knowledge — the revision's content, nothing taken from the session itself | 通过 | 16 |
| 24 | the proposals name their sources in the audit (session and range) | 通过 | 4 |

真实的 access、sync、project、bothost 服务，假企微，Postgres，无头 Chrome。总 bot 的引擎是替身，以 org:bot 直连 bothost 的 daily 宿主端口，扮演模型按 Trigger 调 `knowledge.write`；编排器是替身。Issue 经真实派工链路完成（李四设备上的外部接收端认领、回报，答复不需评审，交付即被接受）。截图在 `e2e/report/session-knowledge/`：`session-knowledge/1-knowledge-reviewer-without-session.png`、`session-knowledge/2-knowledge-reviewer-with-session.png`、`session-knowledge/3-session-suggest-form.png`、`session-knowledge/4-session-suggest-sent.png`
