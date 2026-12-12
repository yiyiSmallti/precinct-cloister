package orch

import (
	"context"
	"testing"
)

func TestCloudAnswer(t *testing.T) {
	for _, code := range []int{0, 1} {
		r := newRig(t)
		id := "task_answer"
		if code != 0 {
			id = "task_failure"
		}
		if _, err := r.m.Launch(context.Background(), taskSpec(id, 0), nil); err != nil {
			t.Fatal(err)
		}
		h := r.ex.last(id)
		h.Say(`{"type":"progress","session_answer":"你好 1962"}`)
		h.Exit(code)
		waitFor(t, "terminal event", func() bool {
			events := r.storedEvents(t, id)
			if len(events) < 2 {
				return false
			}
			last := events[len(events)-1]
			if code == 0 {
				return last.Type == "finished" && last.Summary == "你好 1962" && last.SnapshotID != ""
			}
			return last.Type == "failed" && last.Summary != "你好 1962"
		})
	}
}
