# 评审 bot 的意见回到执行 bot（Gitea 代码交付）

运行于 2026-12-21T03:25:05.072Z · 结果：**通过** · 19/19 步

| # | 步骤 | 结果 | 耗时 ms |
| --- | --- | --- | --- |
| 1 | serve.ts comes up with CLOISTER_E2E_GITEA=1 (the project service knows codex, uid 3, as the review bot) | 通过 | 1628 |
| 2 | A makes a code Issue on acme/app for B; B's device bot takes it and starts it (running, on B's ticket) | 通过 | 585 |
| 3 | B pushes and opens the PR: delivery round 1 on head 1, the Issue is in review; CI reports success on head 1 (webhook 204) | 通过 | 221 |
| 4 | a marked COMMENT review on head 1 saying 「未发现高置信度 P0–P2 问题」 (webhook 204): no issue.review, the Issue stays in review; one bot_review_clear event on round 1 with the report's text, still one after the project service looks at the PR again | 通过 | 41 |
| 5 | a bot PR comment without the marker, and A quoting the marker in a comment of her own: no issue.review; A's stays a member comment (issue.comment as A) | 通过 | 33 |
| 6 | a marked COMMENT review on head 1 with 1 line comment → exactly one issue.review for B's bot: human:false, from the project, on B's ticket and generation 1 | 通过 | 21 |
| 7 | its text is the review bot's findings as data: the summary, then the line comment as 「greet.go:4 + 内容」, and how to treat them (verify, fix real problems, skip pure suggestions, say per finding what was done) | 通过 | 0 |
| 8 | round 1 is changes_requested, the Issue is back to running, and its timeline has one bot_review event with the findings (round 1, head 1) | 通过 | 0 |
| 9 | the project service looks at the PR twice more (webhooks 204; CI green on head 1, the findings still open): no second issue.review, the Issue stays running, not 待评审 | 通过 | 36 |
| 10 | B pushes head 2 (round 2, in review); B's bot reports ready with what it changed → a ready_report event on the Issue with that text; state and deliveries unchanged | 通过 | 543 |
| 11 | a marked review with findings on head 1, now an earlier head (commit_id and head= both head 1): no new issue.review, the Issue stays in review | 通过 | 18 |
| 12 | the bot's fallback PR comment (marked, head 2, line findings folded in) → the second issue.review (human:false) with greet.go:3; round 2 changes_requested, the Issue running | 通过 | 19 |
| 13 | head 3 (round 3, CI green), a third marked review with findings: no third issue.review; a bot_review_held event says 2 rounds were sent and leaves it to a person | 通过 | 286 |
| 14 | looking at the PR again does not resend; round 3 stays open and the Issue in review (待评审) for A | 通过 | 2 |
| 15 | head 4 (round 4, CI green), the bot's re-review finds nothing → one bot_review_clear on round 4, no issue.review; round 4 stays open and the Issue 待评审 | 通过 | 593 |
| 16 | A approves round 4 through the project API → 409 (approving and merging stay on the PR); A asks for changes there instead → round 4 changes_requested, the Issue running, a third issue.review for B's bot as A's request (human:true) with A's text, one changes_requested event on round 4 | 通过 | 8 |
| 17 | the project service looks at the PR again (head 4, CI green, no Gitea review asking for changes): round 4 stays changes_requested and the Issue running, not back to 待评审 | 通过 | 17 |
| 18 | every webhook was taken (204) and the project service only read Gitea (GET) with its reader token | 通过 | 11 |
| 19 | SIGTERM stops serve.ts with exit 0 | 通过 | 125 |

真实的 access、sync、bothost 与 project 服务（e2e/serve.ts，CLOISTER_E2E_GITEA=1），假 Gitea（e2e/fake-gitea.ts）里 codex（uid 3）按 gitea-codex-review 的格式发评审和 PR 评论；B 的设备引擎由脚本经 Sync 扮演。issue.review 命令直接读 project_outbox，时间线读 Issue 接口的 events。复现：`DATABASE_URL=postgres://<用户>@<主机>:<端口>/postgres npm run e2e:review-bot-rework`。
