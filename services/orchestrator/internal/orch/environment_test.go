package orch

import (
	"context"
	"testing"

	"github.com/yiyiSmallti/precinct-cloister/services/orchestrator/internal/spec"
)

func cloudSpec(id string, cpu, mem int) spec.TaskSpec {
	sp := taskSpec(id, 0)
	sp.CloudEnvironment = &spec.CloudEnvironment{Name: "开发", CPU: cpu, MemoryGiB: mem, Runtime: "index", Model: "deepseek/flash", Effort: "high"}
	return sp
}

func TestCloudValidation(t *testing.T) {
	for _, p := range [][2]int{{0, 1}, {1, 0}, {11, 1}, {1, 17}} {
		sp := cloudSpec("bad", p[0], p[1])
		if _, err := resources(&sp); err == nil {
			t.Fatal(p)
		}
	}
	sp := cloudSpec("ok", 10, 16)
	r, err := resources(&sp)
	if err != nil || r.CPU != 10 || r.MemoryBytes != 16<<30 {
		t.Fatal(r, err)
	}
	sp.CloudEnvironment.Runtime = "codex"
	if _, err := resources(&sp); err != nil {
		t.Fatal(err)
	}
	sp.CloudEnvironment.Runtime = "other"
	if _, err := resources(&sp); err == nil {
		t.Fatal("unknown runtime")
	}
}

func TestCloudIndependentEnvironments(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()
	ids := []string{"task_first", "task_second", "task_third"}
	results := make(chan error, len(ids))
	for _, id := range ids {
		go func(id string) {
			_, err := r.m.Launch(ctx, cloudSpec(id, 10, 16), nil)
			results <- err
		}(id)
	}
	for range ids {
		if err := <-results; err != nil {
			t.Error(err)
		}
	}
	if t.Failed() {
		return
	}
	if _, err := r.m.Pause(ctx, ids[0], 0); err != nil {
		t.Fatal(err)
	}
	if _, err := r.m.Resume(ctx, ids[0], "", "renew", ""); err != nil {
		t.Fatal(err)
	}
	for _, id := range ids {
		if _, err := r.m.Cancel(ctx, id); err != nil {
			t.Fatal(err)
		}
	}
}
