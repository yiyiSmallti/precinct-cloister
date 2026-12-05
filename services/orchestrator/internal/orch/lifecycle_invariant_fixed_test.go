package orch

// 已修复的反例 CEX-O1（原 lifecycle_invariant_cex_test.go，修复后转正）：沙箱停下（暂停/取消）后，pump 仍把它 stdout 里还没读完的行作为事件发出去，
// 于是事件流里出现 paused/dropped 之后的 progress；暂停后马上恢复时，这些旧运行的行排在 resumed 之后，
// 看起来像新运行发的（项目任务还会被 identifyEvent 盖上新的 run 号）。
// 原因：orch.go pump() 只对 report 检查 m.getRun(taskID) == r，其它事件不看运行是否仍是当前运行。
// 修复：pump 经 emitFromRun 在任务锁里、且仅当 r 仍是当前运行且没在停时才入库（Pause/Cancel/endRun 在锁里先置 stopping）。
// 运行（应通过）：
//   cd services/orchestrator && go test -race -run CEX -count=1 -v ./internal/orch/

import (
	"context"
	"testing"
	"time"
)

// afterStop returns the non-lifecycle events stored after the first event of type stop.
func afterStop(evs []string, stop string) []string {
	for i, e := range evs {
		if e == stop {
			out := []string{}
			for _, x := range evs[i+1:] {
				if !lifecycle[x] {
					out = append(out, x)
				}
			}
			return out
		}
	}
	return nil
}

func TestCEXProgressAfterPause(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()
	if _, err := r.m.Launch(ctx, taskSpec("task_c", 0), nil); err != nil {
		t.Fatal(err)
	}
	h := r.ex.last("task_c")
	// 沙箱在被停之前写了 40 行进度（真实 ctrexec：读 stdout 的协程把它们放进 256 行的缓冲，pump 逐行入库，比写得慢）。
	for i := 0; i < 40; i++ {
		h.Say(progressLine(i))
	}
	if _, err := r.m.Pause(ctx, "task_c", 0); err != nil {
		t.Fatal(err)
	}
	time.Sleep(300 * time.Millisecond) // 让 pump 把缓冲读完
	evs := types(r.storedEvents(t, "task_c"))
	tk, _ := r.m.Task(ctx, "task_c")
	late := afterStop(evs, "paused")
	// 期望：任务已 paused，paused 之后没有这段运行的进度事件。实际：paused 之后还有若干 progress。
	if len(late) > 0 {
		t.Fatalf("任务状态 %s，paused 之后仍入库 %d 条进度事件\n事件流：%v", tk.State, len(late), evs)
	}
}

func TestCEXOldRunLinesAfterResume(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()
	if _, err := r.m.Launch(ctx, taskSpec("task_d", 0), nil); err != nil {
		t.Fatal(err)
	}
	h := r.ex.last("task_d")
	for i := 0; i < 40; i++ {
		h.Say(progressLine(i))
	}
	if _, err := r.m.Pause(ctx, "task_d", 0); err != nil {
		t.Fatal(err)
	}
	if _, err := r.m.Resume(ctx, "task_d", "", "lt2", ""); err != nil {
		t.Fatal(err)
	}
	time.Sleep(300 * time.Millisecond)
	// 新运行一行都没写；resumed 之后的进度只能来自已停掉的第 1 段运行。
	evs := types(r.storedEvents(t, "task_d"))
	late := afterStop(evs, "resumed")
	if len(late) > 0 {
		t.Fatalf("第 2 段运行没有输出，resumed 之后却有 %d 条进度（来自第 1 段）\n事件流：%v", len(late), evs)
	}
}

func TestCEXProgressAfterCancel(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()
	if _, err := r.m.Launch(ctx, taskSpec("task_e", 0), nil); err != nil {
		t.Fatal(err)
	}
	h := r.ex.last("task_e")
	for i := 0; i < 40; i++ {
		h.Say(progressLine(i))
	}
	if _, err := r.m.Cancel(ctx, "task_e"); err != nil {
		t.Fatal(err)
	}
	time.Sleep(300 * time.Millisecond)
	evs := types(r.storedEvents(t, "task_e"))
	// cancelled 是终态（dropped 之后不该再有事件）
	if late := afterStop(evs, "dropped"); len(late) > 0 {
		t.Fatalf("任务已取消（dropped），之后仍入库 %d 条进度事件\n事件流：%v", len(late), evs)
	}
}
