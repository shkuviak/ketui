package diag

import (
	"context"
	"errors"
	"slices"
	"sync"
	"time"
)

const (
	// keepFinished is how many finished tasks are kept.
	keepFinished = 100
	// slowRequest is how long a request that succeeds must take to be kept once finished: the
	// others would push everything else out.
	slowRequest = time.Second
)

// Kind is what sort of work a task is.
type Kind int

const (
	// Load is the first list of a kind, until its objects are in the cache.
	Load Kind = iota
	// Discovery lists the kinds of a cluster.
	Discovery
	// Request is one request to a cluster.
	Request
	// Queued is a request that waits for its turn (rate limit, priorities). It isn't kept once
	// finished.
	Queued
)

// State is how far a task is.
type State int

const (
	Running State = iota
	Done
	Failed
	Cancelled
)

// Work says what a task does. It has facts only: how to word them is up to the Frontend.
type Work struct {
	Kind         Kind
	Context      string
	Subject      string // Load: the resource (`deployments.apps`); Request: its method and path
	Namespace    string // Load: "" = all of them
	MetadataOnly bool   // Load: not whole objects
	Priority     string // Request, Queued: who waits for it
}

// TaskInfo describes a task at one moment.
type TaskInfo struct {
	Work
	ID      uint64
	State   State
	Started time.Time
	Ended   time.Time // zero while it runs
	Error   string    // why it failed, or the last error of a task that tries again
}

// Tasks holds the running tasks and the last finished ones. A nil *Tasks records nothing.
type Tasks struct {
	subscribers
	now func() time.Time

	mu       sync.Mutex
	lastID   uint64
	running  []*Task    // oldest first
	finished []TaskInfo // first finished first
}

// NewTasks returns an empty registry; now is its clock.
func NewTasks(now func() time.Time) *Tasks { return &Tasks{now: now} }

// Task is a running task. A nil *Task does nothing.
type Task struct {
	tasks *Tasks
	info  TaskInfo // guarded by tasks.mu
}

// Begin records a task. Call End once it is over.
func (t *Tasks) Begin(w Work) *Task {
	if t == nil {
		return nil
	}
	t.mu.Lock()
	t.lastID++
	task := &Task{tasks: t, info: TaskInfo{Work: w, ID: t.lastID, Started: t.now()}}
	t.running = append(t.running, task)
	t.mu.Unlock()
	t.notify()
	return task
}

// Retrying records the error of a task that goes on.
func (k *Task) Retrying(err error) {
	if k == nil {
		return
	}
	k.tasks.mu.Lock()
	changed := k.info.State == Running && k.info.Error != err.Error()
	if changed {
		k.info.Error = err.Error()
	}
	k.tasks.mu.Unlock()
	if changed {
		k.tasks.notify()
	}
}

// End records the result of the task (nil = success). Only the first call counts.
func (k *Task) End(err error) {
	if k == nil {
		return
	}
	if k.tasks.end(k, err) {
		k.tasks.notify()
	}
}

func (t *Tasks) end(k *Task, err error) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	if k.info.State != Running {
		return false
	}
	k.info.Ended = t.now()
	switch {
	case err == nil:
		k.info.State, k.info.Error = Done, ""
	case errors.Is(err, context.Canceled):
		k.info.State = Cancelled
	default:
		k.info.State, k.info.Error = Failed, err.Error()
	}
	if i := slices.Index(t.running, k); i >= 0 {
		t.running = slices.Delete(t.running, i, i+1)
	}
	if worthKeeping(k.info) {
		if len(t.finished) == keepFinished {
			t.finished = slices.Delete(t.finished, 0, 1)
		}
		t.finished = append(t.finished, k.info)
	}
	return true
}

func worthKeeping(i TaskInfo) bool {
	switch i.Kind {
	case Queued:
		return false
	case Request:
		return i.State == Failed || i.Ended.Sub(i.Started) >= slowRequest
	default:
		return true
	}
}

// List returns the running tasks, oldest first, and the last finished ones, last finished first.
func (t *Tasks) List() (running, finished []TaskInfo) {
	t.mu.Lock()
	defer t.mu.Unlock()
	for _, k := range t.running {
		running = append(running, k.info)
	}
	finished = slices.Clone(t.finished)
	slices.Reverse(finished)
	return running, finished
}
