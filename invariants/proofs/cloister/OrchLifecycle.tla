---------------------------- MODULE OrchLifecycle ----------------------------
(***************************************************************************)
(* 编排器任务生命周期（services/orchestrator/internal/orch/orch.go）与 watchdog 判定      *)
(* （services/watchdog/src/watchdog.ts tasks()/judge()）的交互模型，单个任务。            *)
(*                                                                         *)
(* 与代码的对应：                                                          *)
(*  - st/run       = tasks 行的 state 与 run（PutTask 写）。                         *)
(*  - log          = task_events（AppendEvent 追加）；每条记 type 与 ghost 字段 from：   *)
(*                   它实际来自哪段运行（代码里不存，模型用来写性质）。                      *)
(*  - buf[k]       = 第 k 段运行的 stdout 里已写出、pump 还没读的行（ctrexec 的 256 行缓冲）。 *)
(*  - start()：markRunning（PutTask state=running, run+1）与 emit("started"/"resumed")   *)
(*    是两步，中间有 executor.Run 等；建成 MarkRunning 与 EmitStart 两个动作，pc 记中间态。 *)
(*  - Pause/Cancel 在任务锁里一次做完（Stop + finish + PutTask + emit），建成一步。        *)
(*  - pump(k)：从 buf[k] 取一行入库；原代码不看 k 是否仍是当前运行（FixPump=TRUE 时加上检查）。*)
(*  - Watchdog：state=running 时看最新事件；最新事件“是进展、且已经很久”就以当前 run 认定停滞。*)
(*    时间抽象掉：任何不是本段运行开始事件的“旧事件”都可能已经很久（最坏情况）。              *)
(*    FixWatchdog=TRUE：只看当前 run 的开始事件之后的事件（没有就不判）。                    *)
(***************************************************************************)
EXTENDS Naturals, Sequences

CONSTANTS MaxRuns, MaxLines, FixPump, FixWatchdog,
          WdSkipEnded  \* 代码里的 watchdog 修复：最新事件是上一段运行的结束事件（paused/dropped）时不判

VARIABLES st, run, pc, log, buf, said, judged

vars == <<st, run, pc, log, buf, said, judged>>

Lifecycle == {"started", "resumed", "paused", "dropped"}

Init ==
  /\ st = "pending" /\ run = 0 /\ pc = "idle"
  /\ log = <<>> /\ buf = [k \in 1..MaxRuns |-> 0] /\ said = 0
  /\ judged = <<>>     \* watchdog 的认定：<<认定的 run, 依据事件的 from>>

Log(t, k) == log' = Append(log, [type |-> t, from |-> k])

\* start()：markRunning
MarkRunning ==
  /\ pc = "idle" /\ run < MaxRuns /\ st \in {"pending", "paused"}
  /\ st' = "running" /\ run' = run + 1 /\ pc' = "starting"
  /\ UNCHANGED <<log, buf, said, judged>>

\* start()：setRun + emit("started" | "resumed")
EmitStart ==
  /\ pc = "starting"
  /\ Log(IF run = 1 THEN "started" ELSE "resumed", run)
  /\ pc' = "idle"
  /\ UNCHANGED <<st, run, buf, said, judged>>

\* 沙箱写一行进度（只有已登记、在跑的运行才有沙箱）
Say ==
  /\ st = "running" /\ pc = "idle" /\ said < MaxLines
  /\ buf' = [buf EXCEPT ![run] = @ + 1] /\ said' = said + 1
  /\ UNCHANGED <<st, run, pc, log, judged>>

\* pump(k) 读出一行并 emit
Pump(k) ==
  /\ buf[k] > 0
  /\ buf' = [buf EXCEPT ![k] = @ - 1]
  /\ IF FixPump /\ ~(k = run /\ st = "running") THEN UNCHANGED log ELSE Log("progress", k)
  /\ UNCHANGED <<st, run, pc, said, judged>>

\* Pause：在锁里停沙箱、写快照、PutTask(paused)、emit(paused)
Pause ==
  /\ st = "running" /\ pc = "idle"
  /\ st' = "paused" /\ Log("paused", run)
  /\ UNCHANGED <<run, pc, buf, said, judged>>

Cancel ==
  /\ st \in {"running", "paused"} /\ pc = "idle"
  /\ st' = "cancelled" /\ Log("dropped", run)
  /\ UNCHANGED <<run, pc, buf, said, judged>>

\* 当前运行的开始事件之后的那一段
Since(r) == LET idx == {i \in 1..Len(log) : log[i].type \in {"started", "resumed"} /\ log[i].from = r}
            IN IF idx = {} THEN <<>> ELSE SubSeq(log, CHOOSE i \in idx : TRUE, Len(log))

Watchdog ==
  /\ st = "running"
  /\ LET view == IF FixWatchdog THEN Since(run)
                 ELSE IF WdSkipEnded /\ Len(log) > 0 /\ log[Len(log)].type \in {"paused", "dropped"} THEN <<>>
                 ELSE log IN
     /\ Len(view) > 0
     /\ LET e == view[Len(view)] IN
        \* 最新事件不是“刚开始”（started/resumed 本身时间也会老，但代码以它为本段运行的起点；
        \* 这里只关心依据是否属于被认定的 run）
        /\ e.type \notin {"started", "resumed"}
        /\ judged' = Append(judged, <<run, e.from>>)
  /\ Len(judged) < 2
  /\ UNCHANGED <<st, run, pc, log, buf, said>>

Next == MarkRunning \/ EmitStart \/ Say \/ Pause \/ Cancel \/ Watchdog \/ \E k \in 1..MaxRuns : Pump(k)

Spec == Init /\ [][Next]_vars

\* 停下（paused/dropped）之后，直到下一次开始事件，事件流里不再有进度
QuietWhenStopped ==
  \A i \in 1..Len(log) : log[i].type = "progress" =>
     ~\E j \in 1..(i - 1) : /\ log[j].type \in {"paused", "dropped"}
                            /\ ~\E m \in (j + 1)..(i - 1) : log[m].type \in {"started", "resumed"}
\* 开始事件之后的进度属于这段运行（不会把旧运行的输出算到新运行头上）
ProgressBelongsToRun ==
  \A i \in 1..Len(log) : log[i].type = "progress" =>
     \A j \in 1..(i - 1) : log[j].type \in {"started", "resumed"} => log[i].from >= log[j].from
\* watchdog 认定某段运行停滞时，依据的事件来自这段运行
WatchdogJudgesOwnRun == \A i \in 1..Len(judged) : judged[i][1] = judged[i][2]

TypeOK == st \in {"pending", "running", "paused", "cancelled"} /\ run \in 0..MaxRuns
=============================================================================
