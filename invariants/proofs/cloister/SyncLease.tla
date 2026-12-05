------------------------------ MODULE SyncLease ------------------------------
(***************************************************************************)
(* services/sync 单写者租约（services/sync/src/app.ts 的 leases 路由）的状态模型。 *)
(*                                                                         *)
(* 与代码的对应：                                                          *)
(*  - row        = leases 表里 (org_user_id, resource) 的那一行；absent 表示没有行  *)
(*                 （从未 acquire，或 DELETE /v1/sync/bot 清掉了）。            *)
(*  - 每个改租约/写数据的请求都是一个事务：tx() 先 BEGIN（Postgres now() 在这一刻定格），*)
(*    再 loadLease(lock=true) 取 advisory 锁 + FOR UPDATE，之后的检查与写入原子完成。 *)
(*    所以每个操作建成两步：Begin(记下 start = 当时的时钟) 与 Commit(持锁原子执行)。  *)
(*    只有 renew 用到 start（expires_at = now() + ttl_s），acquire/transfer/reclaim  *)
(*    也用 now()，这里把它们建成一步（它们的 start 与 commit 的差不影响下列性质）。     *)
(*  - effectiveState：held 且 expires_at <= 现在 ⇒ expired（JS Date.now()，<=）。    *)
(*  - 令牌：每次 issueLease 生成新随机 token，库里只存其哈希；这里用全局递增编号代表。 *)
(*  - 抽象掉：多个资源/用户（互不影响）、holder 种类（task/cloud_bot 只是 id）、        *)
(*    事件推送、JS 时钟与数据库时钟的偏差（模型里是同一个时钟 t）。                    *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS Devices, TTL, MaxTime, MaxSteps, EnablePurge, NoTok, Slots,
          FixPurge,   \* 修复后：DELETE /v1/sync/bot 不删行，置 released（保留 generation）
          FixRenew    \* 修复后：expires_at = GREATEST(expires_at, clock_timestamp() + ttl_s)，取锁后的时钟

VARIABLES t, row, local, pend, nextTok, writes, issued, renewed, steps

vars == <<t, row, local, pend, nextTok, writes, issued, renewed, steps>>

Absent == [present |-> FALSE, gen |-> 0, holder |-> NoTok, state |-> "none", exp |-> 0, tok |-> NoTok]

Init ==
  /\ t = 0
  /\ row = Absent
  /\ local = [d \in Devices |-> NoTok]      \* 设备自以为持有的令牌（acquire/transfer 应答里拿到的）
  /\ pend = [p \in Devices \X Slots |-> [busy |-> FALSE, start |-> 0, tok |-> NoTok]]  \* 已 BEGIN、未拿锁的 renew（同一设备可有几个并发请求）
  /\ nextTok = 1
  /\ writes = <<>>        \* 成功写入（revision）记下的 lease_generation，按提交顺序
  /\ issued = <<>>        \* 每次签发的 generation，按提交顺序
  /\ renewed = <<>>       \* 同一代里续约提交后的 expires_at，按提交顺序
  /\ steps = 0

Held == row.present /\ row.state = "held" /\ t < row.exp      \* effectiveState(l) = 'held'
Holds(tok) == Held /\ tok # NoTok /\ row.tok = tok           \* requireHolder

Step == steps' = steps + 1 /\ steps < MaxSteps

Issue(d, ttl) ==            \* issueLease：generation = prev.generation + 1（没有行时为 1）
  /\ row' = [present |-> TRUE, gen |-> row.gen + 1, holder |-> d, state |-> "held", exp |-> t + ttl, tok |-> nextTok]
  /\ issued' = Append(issued, row.gen + 1)
  /\ renewed' = <<>>
  /\ nextTok' = nextTok + 1

Tick == t < MaxTime /\ t' = t + 1 /\ UNCHANGED <<row, local, pend, nextTok, writes, issued, renewed, steps>>

Acquire(d) ==
  /\ Step /\ ~Held
  /\ Issue(d, TTL)
  /\ local' = [local EXCEPT ![d] = nextTok]
  /\ UNCHANGED <<t, pend, writes>>

Transfer(d, e) ==
  /\ Step /\ Holds(local[d])
  /\ Issue(e, TTL)
  /\ local' = [local EXCEPT ![d] = NoTok, ![e] = nextTok]
  /\ UNCHANGED <<t, pend, writes>>

Reclaim(d, e) ==           \* 用户强制：不看当前持有者
  /\ Step
  /\ Issue(e, TTL)
  /\ local' = [local EXCEPT ![e] = nextTok]
  /\ UNCHANGED <<t, pend, writes>>

Release(d) ==
  /\ Step /\ Holds(local[d])
  /\ row' = [row EXCEPT !.state = "released", !.tok = NoTok, !.exp = t]
  /\ local' = [local EXCEPT ![d] = NoTok]
  /\ UNCHANGED <<t, pend, nextTok, writes, issued, renewed>>

Write(d) ==                \* POST revisions / streams：requireHolder 后写入，记下 l.generation
  /\ Step /\ Holds(local[d])
  /\ writes' = Append(writes, row.gen)
  /\ UNCHANGED <<t, row, local, pend, nextTok, issued, renewed>>

StaleWrite(d) ==           \* 拿旧令牌写：必须被拒（这里只在“会被接受”时才算一步，用于检查栅栏）
  /\ Step /\ local[d] # NoTok /\ local[d] # row.tok /\ Holds(local[d])
  /\ writes' = Append(writes, 0)
  /\ UNCHANGED <<t, row, local, pend, nextTok, issued, renewed>>

BeginRenew(d, k) ==
  /\ Step /\ ~pend[<<d, k>>].busy /\ local[d] # NoTok
  /\ pend' = [pend EXCEPT ![<<d, k>>] = [busy |-> TRUE, start |-> t, tok |-> local[d]]]
  /\ UNCHANGED <<t, row, local, nextTok, writes, issued, renewed>>

CommitRenew(d, k) ==       \* UPDATE leases SET expires_at = now() + ttl_s —— now() 是事务开始时刻
  /\ pend[<<d, k>>].busy
  /\ pend' = [pend EXCEPT ![<<d, k>>].busy = FALSE]
  /\ LET newExp == IF FixRenew THEN (IF row.exp > t + TTL THEN row.exp ELSE t + TTL) ELSE pend[<<d, k>>].start + TTL IN
     IF Holds(pend[<<d, k>>].tok)
       THEN /\ row' = [row EXCEPT !.exp = newExp]
            /\ renewed' = Append(renewed, newExp)
       ELSE UNCHANGED <<row, renewed>>
  /\ UNCHANGED <<t, local, nextTok, writes, issued, steps>>

Purge ==                   \* DELETE /v1/sync/bot：成员退出，清 bot 工作区并删掉租约行
  /\ EnablePurge /\ Step /\ row.present
  /\ row' = IF FixPurge THEN [row EXCEPT !.state = "released", !.tok = NoTok, !.exp = t] ELSE Absent
  /\ UNCHANGED <<t, local, pend, nextTok, writes, issued, renewed>>

Next ==
  \/ Tick \/ Purge
  \/ \E d \in Devices : Acquire(d) \/ Release(d) \/ Write(d) \/ StaleWrite(d)
  \/ \E d \in Devices, k \in Slots : BeginRenew(d, k) \/ CommitRenew(d, k)
  \/ \E d, e \in Devices : Transfer(d, e) \/ Reclaim(d, e)

Spec == Init /\ [][Next]_vars

Mono(s) == \A i, j \in 1..Len(s) : i < j => s[i] <= s[j]
StrictMono(s) == \A i, j \in 1..Len(s) : i < j => s[i] < s[j]

\* 栅栏：只有当前代的令牌能写；旧令牌永远写不进去
NoStaleWrite == \A i \in 1..Len(writes) : writes[i] # 0
\* 单写者：任一时刻至多一个设备的令牌能通过 requireHolder
SingleWriter == Cardinality({d \in Devices : Holds(local[d])}) <= 1
\* 写入的代数沿提交顺序单调不减（新修订不会出自旧一代）
WriteGenMonotone == Mono(writes)
\* lease.schema："generation increments on every acquire, transfer, or forced reclaim"
GenStrictlyIncreasing == StrictMono(issued)
\* 同一代里续约只会把到期时间往后推
RenewMonotone == Mono(renewed)

TypeOK == t \in 0..MaxTime /\ nextTok \in Nat
=============================================================================
