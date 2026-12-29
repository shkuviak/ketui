package diag

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"
)

type testClock struct{ at time.Time }

func (c *testClock) now() time.Time { return c.at }

func newTestTasks() (*Tasks, *testClock) {
	c := &testClock{at: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)}
	return NewTasks(c.now), c
}

func load(resource string) Work { return Work{Kind: Load, Context: "dev", Subject: resource} }

func subjects(list []TaskInfo) string {
	out := ""
	for _, i := range list {
		out += i.Subject + " "
	}
	return out
}

func TestTasksGoFromRunningToFinished(t *testing.T) {
	tasks, clock := newTestTasks()
	pods := tasks.Begin(load("pods"))
	nodes := tasks.Begin(load("nodes"))
	if running, finished := tasks.List(); subjects(running) != "pods nodes " || len(finished) != 0 {
		t.Fatalf("running %v, finished %v", running, finished)
	}
	clock.at = clock.at.Add(3 * time.Second)
	pods.End(nil)
	nodes.End(errors.New("boom"))
	running, finished := tasks.List()
	if len(running) != 0 || subjects(finished) != "nodes pods " {
		t.Fatalf("running %v, finished %v", running, finished)
	}
	if n := finished[0]; n.State != Failed || n.Error != "boom" {
		t.Errorf("nodes: %+v", n)
	}
	if p := finished[1]; p.State != Done || p.Ended.Sub(p.Started) != 3*time.Second {
		t.Errorf("pods: %+v", p)
	}
}

func TestOnlyTheFirstEndCounts(t *testing.T) {
	tasks, _ := newTestTasks()
	k := tasks.Begin(load("pods"))
	k.End(fmt.Errorf("stopped: %w", context.Canceled))
	k.End(errors.New("late"))
	k.Retrying(errors.New("later"))
	_, finished := tasks.List()
	if len(finished) != 1 || finished[0].State != Cancelled || finished[0].Error != "" {
		t.Errorf("finished: %+v", finished)
	}
}

func TestRetryingKeepsTheTaskRunning(t *testing.T) {
	tasks, _ := newTestTasks()
	k := tasks.Begin(load("pods"))
	k.Retrying(errors.New("refused"))
	if running, _ := tasks.List(); len(running) != 1 || running[0].Error != "refused" {
		t.Fatalf("running: %+v", running)
	}
	k.End(nil)
	if _, finished := tasks.List(); finished[0].Error != "" {
		t.Errorf("a success keeps the error %q", finished[0].Error)
	}
}

func TestOnlyUsefulFinishedTasksAreKept(t *testing.T) {
	tasks, clock := newTestTasks()
	run := func(kind Kind, subject string, took time.Duration, err error) {
		k := tasks.Begin(Work{Kind: kind, Subject: subject})
		clock.at = clock.at.Add(took)
		k.End(err)
	}
	run(Request, "fast", slowRequest-1, nil)
	run(Request, "slow", slowRequest, nil)
	run(Request, "failed", 0, errors.New("403"))
	run(Queued, "queued", time.Minute, nil)
	if _, finished := tasks.List(); subjects(finished) != "failed slow " {
		t.Errorf("finished: %s", subjects(finished))
	}
	for i := range keepFinished + 5 {
		run(Load, fmt.Sprint(i), 0, nil)
	}
	_, finished := tasks.List()
	if len(finished) != keepFinished || finished[0].Subject != fmt.Sprint(keepFinished+4) {
		t.Errorf("%d finished, the last is %s", len(finished), finished[0].Subject)
	}
}

func TestSubscribersAreWokenOnce(t *testing.T) {
	tasks, _ := newTestTasks()
	changed, unsubscribe := tasks.Subscribe()
	tasks.Begin(load("pods")).End(nil)
	<-changed
	select {
	case <-changed:
		t.Error("woken twice for changes it had not read")
	default:
	}
	unsubscribe()
	tasks.Begin(load("nodes"))
	select {
	case <-changed:
		t.Error("woken after it left")
	default:
	}
}

func TestNilTasksRecordNothing(t *testing.T) {
	var tasks *Tasks
	k := tasks.Begin(load("pods"))
	k.Retrying(errors.New("x"))
	k.End(nil)
}
