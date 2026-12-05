package orch

// INV-O1..O4：任务生命周期在并发 Pause/Resume/Cancel/进程自行退出下的不变量（真实 Manager 与 store，假执行器/假 sync）。
// 运行（需要 Postgres，见 invariants/cloister.md）：
//   cd services/orchestrator && go test -race -run Invariant -count=1 ./internal/orch/
// 不变量的有限状态模型另见 invariants/proofs/cloister/OrchLifecycle.tla。

import (
	"context"
	"encoding/json"
	"fmt"
	"math/rand"
	"os"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/spec"
	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/store"
)

// dumpForContracts writes what the API would serve (events, snapshots, task state) to $INV_DUMP_DIR, so the TS test
// services/orchestrator/test/invariants/conformance.invariant.test.ts can check it against contracts/v1.
func dumpForContracts(t *testing.T, r *rig, id string, evs []spec.Event, tk *store.Task) {
	dir := os.Getenv("INV_DUMP_DIR")
	if dir == "" {
		return
	}
	snaps := []json.RawMessage{}
	rows, err := r.st.DB.Query(context.Background(), "SELECT snapshot FROM task_snapshots WHERE task_id = $1", id)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var b []byte
		_ = rows.Scan(&b)
		snaps = append(snaps, b)
	}
	b, _ := json.Marshal(map[string]any{"events": evs, "snapshots": snaps, "task_state": tk.TaskState()})
	if err := os.WriteFile(dir+"/"+id+".json", b, 0o644); err != nil {
		t.Fatal(err)
	}
}

var lifecycle = map[string]bool{"started": true, "resumed": true, "paused": true, "finished": true, "failed": true, "dropped": true}

// checkLifecycle runs the stored lifecycle events through the automaton the code promises:
//
//	none --started--> running --paused|finished|failed--> stopped(kind) --resumed--> running
//	running|stopped(paused) --dropped--> cancelled (terminal)
//
// and returns the automaton's final state ("running", "paused", "finished", "failed", "cancelled").
func checkLifecycle(t *testing.T, task string, evs []spec.Event) (state string, runs int) {
	t.Helper()
	state = "none"
	for i, e := range evs {
		if e.Seq != i+1 {
			t.Fatalf("%s: seq 不连续：第 %d 条是 seq %d", task, i+1, e.Seq)
		}
		if !lifecycle[e.Type] {
			continue
		}
		bad := func() {
			t.Fatalf("%s: 非法迁移 %s --%s-->（seq %d）\n%v", task, state, e.Type, e.Seq, types(evs))
		}
		switch e.Type {
		case "started":
			if state != "none" {
				bad()
			}
			state, runs = "running", runs+1
		case "resumed":
			if state != "paused" && state != "finished" && state != "failed" {
				bad()
			}
			state, runs = "running", runs+1
		case "paused", "finished", "failed":
			if state != "running" {
				bad()
			}
			if e.SnapshotID == "" {
				t.Fatalf("%s: %s 事件没有 snapshot_id", task, e.Type)
			}
			state = e.Type
		case "dropped":
			if state != "running" && state != "paused" {
				bad()
			}
			state = "cancelled"
		}
	}
	return state, runs
}

func types(evs []spec.Event) []string {
	out := make([]string, len(evs))
	for i, e := range evs {
		out[i] = e.Type
	}
	return out
}

func progressLine(n int) string {
	return fmt.Sprintf(`{"type":"progress","summary":"step %d"}`, n)
}

func TestInvariantLifecycleConcurrent(t *testing.T) {
	seed := time.Now().UnixNano()
	if s := os.Getenv("INV_SEED"); s != "" {
		seed, _ = strconv.ParseInt(s, 10, 64)
	}
	t.Logf("INV_SEED=%d", seed)
	r := newRig(t)
	ctx := context.Background()
	const tasks, workers, ops = 4, 3, 25
	for i := 0; i < tasks; i++ {
		if _, err := r.m.Launch(ctx, taskSpec(fmt.Sprintf("task_%d", i), 0), nil); err != nil {
			t.Fatal(err)
		}
	}
	var wg sync.WaitGroup
	for i := 0; i < tasks; i++ {
		id := fmt.Sprintf("task_%d", i)
		for w := 0; w < workers; w++ {
			rng := rand.New(rand.NewSource(seed + int64(i*100+w)))
			wg.Add(1)
			go func() {
				defer wg.Done()
				for k := 0; k < ops; k++ {
					switch op := rng.Intn(10); {
					case op < 3:
						if h := r.ex.last(id); h != nil {
							h.Say(progressLine(k))
						}
					case op < 5:
						_, _ = r.m.Pause(ctx, id, 0)
					case op < 7:
						_, _ = r.m.Resume(ctx, id, "", "lt2_"+id, "")
					case op < 9:
						if h := r.ex.last(id); h != nil {
							h.Exit(rng.Intn(2))
						}
					default:
						if rng.Intn(4) == 0 {
							_, _ = r.m.Cancel(ctx, id)
						}
					}
					time.Sleep(time.Duration(rng.Intn(3)) * time.Millisecond)
				}
			}()
		}
	}
	wg.Wait()
	// 收尾：仍在跑的暂停；等所有 pump 与 endRun 走完（每个句柄都已结束、Manager 不再登记运行）。
	for i := 0; i < tasks; i++ {
		id := fmt.Sprintf("task_%d", i)
		waitFor(t, id+" 安静", func() bool {
			tk, _ := r.m.Task(ctx, id)
			if tk.State == "running" {
				_, _ = r.m.Pause(ctx, id, 0)
				return false
			}
			return r.m.getRun(id) == nil
		})
	}
	time.Sleep(100 * time.Millisecond)
	for i := 0; i < tasks; i++ {
		id := fmt.Sprintf("task_%d", i)
		evs := r.storedEvents(t, id)
		state, runs := checkLifecycle(t, id, evs)
		tk, err := r.m.Task(ctx, id)
		if err != nil {
			t.Fatal(err)
		}
		// INV-O2 数据库里的状态 = 事件流自动机的状态；run = 开始/恢复的次数；last_event_seq = 事件数
		if tk.State != state || tk.Run != runs || tk.LastSeq != len(evs) {
			t.Fatalf("%s: 库里 state=%s run=%d last_event_seq=%d，事件流给出 %s/%d/%d\n%v", id, tk.State, tk.Run, tk.LastSeq, state, runs, len(evs), types(evs))
		}
		// INV-O3 每段运行至多一个快照，且每个快照都由一次结束事件公布，写回一次
		var snaps int
		if err := r.st.DB.QueryRow(ctx, "SELECT count(*) FROM task_snapshots WHERE task_id = $1", id).Scan(&snaps); err != nil {
			t.Fatal(err)
		}
		ends := 0
		for _, e := range evs {
			if e.Type == "paused" || e.Type == "finished" || e.Type == "failed" {
				ends++
			}
		}
		if snaps != ends || snaps > runs {
			t.Fatalf("%s: 快照 %d 个，结束事件 %d 个，运行 %d 段", id, snaps, ends, runs)
		}
		r.sync.mu.Lock()
		head := r.sync.head["ws_"+id]
		r.sync.mu.Unlock()
		if head != ends {
			t.Fatalf("%s: 写回 %d 次，结束事件 %d 个", id, head, ends)
		}
		// INV-O4 没有泄漏的沙箱：每个句柄都结束了，且句柄数 = 运行段数
		r.ex.mu.Lock()
		hs := r.ex.handles[id]
		r.ex.mu.Unlock()
		if len(hs) != runs {
			t.Fatalf("%s: 起了 %d 个沙箱，运行 %d 段", id, len(hs), runs)
		}
		for _, h := range hs {
			select {
			case <-h.Exited():
			default:
				t.Fatalf("%s: 沙箱 %s 没有被停掉", id, h.ID())
			}
		}
		t.Logf("%s: %d 段运行，最终 %s，事件 %v", id, runs, state, types(evs))
		dumpForContracts(t, r, id, evs, tk)
	}
}

// INV-O5 Pause 的 expected_run 栅栏：给的 run 与当前不符时一定 409 run_changed，且什么都不改。
func TestInvariantPauseFence(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()
	if _, err := r.m.Launch(ctx, taskSpec("task_f", 0), nil); err != nil {
		t.Fatal(err)
	}
	if _, err := r.m.Pause(ctx, "task_f", 1); err != nil {
		t.Fatal(err)
	}
	if _, err := r.m.Resume(ctx, "task_f", "", "lt2", ""); err != nil {
		t.Fatal(err)
	}
	for _, stale := range []int{1, 3, -1} {
		_, err := r.m.Pause(ctx, "task_f", stale)
		if e, ok := err.(*Error); !ok || e.Status != 409 || e.Code != "run_changed" {
			t.Fatalf("expected_run=%d：%v", stale, err)
		}
	}
	tk, _ := r.m.Task(ctx, "task_f")
	if tk.State != "running" || tk.Run != 2 {
		t.Fatalf("栅栏改了状态：%s run %d", tk.State, tk.Run)
	}
	if _, err := r.m.Cancel(ctx, "task_f"); err != nil {
		t.Fatal(err)
	}
	// 取消是终态：之后 Resume/Pause/Cancel 都 409
	if _, err := r.m.Resume(ctx, "task_f", "", "lt3", ""); err == nil {
		t.Fatal("取消后还能恢复")
	}
	if _, err := r.m.Cancel(ctx, "task_f"); err == nil {
		t.Fatal("取消后还能再取消")
	}
}
