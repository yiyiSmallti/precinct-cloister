# 会话仓库（ADR 0013 S2）：写入方锁定、追加协议、按权限读与审计、保留清理、服务端 NER

运行于 2026-12-09T09:41:51.306Z · 结果：**通过** · 42/42 步

复现：`DATABASE_URL=postgres://<用户>@<主机>:<端口>/postgres npm run e2e:sessions`（该用户能 CREATE DATABASE；每次建一个临时库与 blob 目录，跑完删除）。

真实的 access 与 sync 服务（子进程）、假企微、替身 Detector gRPC 服务（`gatehouse.plugin.v1.Detector`，认出固定的两个人名，按码点给偏移）；项目、成员与 Issue 直接写进项目服务的表（迁移照常执行），项目服务本身不在验收范围。每个 JSON 应答都按 contracts v1 校验。

| # | 步骤 | 结果 | 耗时 ms |
| --- | --- | --- | --- |
| 1 | sync and access report API version 1.13.0 on /v1/health; sync logs the session repository as on, keyed from the service token, with NER | 通过 | 3 |
| 2 | members enrolled: 张三 (two devices), 李四, 王五 (project owner), 赵六 (not in the project), 钱七 (auditor) | 通过 | 70 |
| 3 | project 账单 (owner 王五; 张三, 李四 members) with Issue iss_42; 钱七 granted sessions.read by the administrator | 通过 | 2 |
| 4 | the administrator sets rules.sessions (ner auto, PERSON masked); devices get it in their policy snapshot | 通过 | 24 |
| 5 | GET /v1/sessions/config: one 32-byte redaction key and key_id for every device of the organization; not to services | 通过 | 4 |
| 6 | 张三's laptop creates the session (201) and updates its manifest (200); writer = 张三 on that laptop, ner_state done | 通过 | 12 |
| 7 | a manifest that does not conform (unknown status) → 400 | 通过 | 1 |
| 8 | a session between turns is idle (1.13.0): its manifest is kept as idle and listed under status=idle; idle is no ending status (end → 400); the next turn makes it running again | 通过 | 6 |
| 9 | 张三's second device cannot write the same session (manifest, events, end: 403 forbidden), nor 李四, nor a service; each refusal is audited session.write denied | 通过 | 9 |
| 10 | 24 concurrent manifest and end puts from 张三's second device (more than the 10 database connections): all answered 403 within 30 s, each audited session.write denied; the session still reads | 通过 | 21 |
| 11 | first segment (seq 1-3, offset 0) is stored: 200 {length 3, segment}; the server asked the detector about each text field (the two messages, the tool's two arguments, its result "…" that has no letters) and not about structure (type, role, tool name) | 通过 | 21 |
| 12 | NER on: 王小明 is stored as the organization's placeholder ({{PERSON_xxxxxxxx}}, HMAC of the session key) in the message and the tool arguments; the stored bytes differ from the request; ner_hits counts them | 通过 | 1 |
| 13 | the same segment again (same segment_id, answer lost) → 200 {length 3, duplicate: true}, nothing written twice | 通过 | 1 |
| 14 | another segment at a stale offset (0) → 409 offset_conflict, current {length 3, segments [the stored one, with segment_id, offset, first_seq, last_seq]} | 通过 | 1 |
| 15 | an offset past the end (5 of 3) → 409 offset_conflict with length 3 and no segments | 通过 | 1 |
| 16 | seq with a gap, a first seq that is not offset+1, a segment_id whose seq range is not the body's, and no segment_id → 400 each; the session is unchanged | 通过 | 3 |
| 17 | the next segment (seq 4-5) appends at offset 3; its compaction becomes the summary; the session ends (status done, usage) | 通过 | 5 |
| 18 | events read from an offset, bounded by limit: seq 3, 4 of length 5 | 通过 | 1 |
| 19 | NER on: a message that is only a phone number (13800138000) and a tool argument that is one are stored as {{PHONE_xxxxxxxx}}; ner_hits PHONE 2 | 通过 | 7 |
| 20 | paging over a ~1 MiB event: offset 0 gives seq 1 only (the big one does not fit and seq 3 of the next segment is not taken past it), offset 1 gives seq 2, offset 2 gives seq 3 | 通过 | 177 |
| 21 | an event text with an escaped NUL (\u0000) is stored (200) and read back as sent; the summary and search text drop the NUL; the session takes the next segment | 通过 | 11 |
| 22 | 李四 (same project) reads 张三's session on the Issue: manifest and events; both reads audited session.read ok, on behalf of 张三 | 通过 | 16 |
| 23 | 张三 reading his own session is not audited | 通过 | 1 |
| 24 | 赵六 (not in the project) is refused (403 forbidden, manifest and events), each refusal audited session.read denied; his list is empty | 通过 | 3 |
| 25 | a session in the project's code workspace without an Issue: the owner 王五 reads it, the member 李四 does not; one outside any project: neither | 通过 | 3 |
| 26 | the list filters by what each may read: 李四 sees S1 and his own S4; 王五 (owner) also S2; neither sees S3 | 通过 | 3 |
| 27 | 钱七 (sessions.read) reads any session, also outside projects, and lists the whole organization; every such read is audited | 通过 | 4 |
| 28 | search: a two-character Chinese term finds S1 by its text; the masked name finds nothing | 通过 | 4 |
| 29 | the org bot reads manifests and summaries (single and list) but not events (403), the refusal audited denied | 通过 | 2 |
| 30 | the administrator reads any session; audited as admin | 通过 | 2 |
| 31 | visibility: self — 李四 no longer reads 张三's Issue session (403, list has only his own), the org bot neither; 张三 and sessions.read still do | 通过 | 5 |
| 32 | 李四 leaves the organization: his session stays, shown with member_left true; project members still read it; his own token is refused | 通过 | 8 |
| 33 | NER off by policy: the manifest says ner_state skipped, the detector is not asked, the name is stored as sent | 通过 | 6 |
| 34 | NER on but the detector is down: the segment is still stored (as sent) and the session turns ner_state skipped | 通过 | 9 |
| 35 | retention_days 0: a run even with "now" ten years on removes nothing | 通过 | 12 |
| 36 | retention_days 30: the session ended 31 days ago is cut to its stub (events, search text, summary and segment bytes gone; links, start/end, member, executor, usage kept; audited session.purge); the one ended 29 days ago is untouched; only the service token may trigger a run | 通过 | 10 |
| 37 | a purged session takes no more events (409 invalid_state) | 通过 | 1 |
| 38 | only the administrator deletes a session: it becomes a stub (purge_reason admin), its events are gone, audited session.delete | 通过 | 7 |
| 39 | 12 rounds of an administrator delete racing an append of the same bytes to another session: that session always reads its event and its bytes stay on disk | 通过 | 80 |
| 40 | an attachment uploaded by 张三 and 王五: deleting 张三's session removes his blob reference and keeps the bytes for 王五; deleting 王五's removes his reference, the blob row and the bytes | 通过 | 14 |
| 41 | an append reusing an attachment while a purge releases the member's reference to it (the purge commits while the append waits on that reference): 400 and nothing stored; after uploading the bytes again the same segment is stored with the attachment, the reference and the bytes in place | 通过 | 69 |
| 42 | every audit record written conforms to the audit-record contract | 通过 | 2 |
