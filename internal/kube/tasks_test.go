package kube

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"
	"time"

	"ketui/internal/diag"
)

func runningSubjects(tasks *diag.Tasks) []string {
	running, _ := tasks.List()
	out := []string{}
	for _, i := range running {
		out = append(out, i.Subject)
	}
	return out
}

func finishedTask(tasks *diag.Tasks, kind diag.Kind, subject string) (diag.TaskInfo, bool) {
	_, finished := tasks.List()
	i := slices.IndexFunc(finished, func(i diag.TaskInfo) bool { return i.Kind == kind && i.Subject == subject })
	if i < 0 {
		return diag.TaskInfo{}, false
	}
	return finished[i], true
}

func TestRequestsAreTasksUntilTheirAnswerIsRead(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/denied" {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		_, _ = w.Write([]byte("rows"))
	}))
	defer srv.Close()
	tasks := diag.NewTasks(time.Now)
	client := &http.Client{Transport: &trackedTransport{tasks: tasks, context: "dev", next: http.DefaultTransport}}
	get := func(path string) *http.Response {
		t.Helper()
		res, err := client.Get(srv.URL + path)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { res.Body.Close() })
		return res
	}

	res := get("/api/v1/pods?limit=500")
	if got := runningSubjects(tasks); !slices.Equal(got, []string{"GET /api/v1/pods"}) {
		t.Errorf("before the answer is read: %v", got)
	}
	if _, err := io.ReadAll(res.Body); err != nil {
		t.Fatal(err)
	}
	if got := runningSubjects(tasks); len(got) != 0 {
		t.Errorf("once the answer is read: %v", got)
	}

	get("/api/v1/pods?watch=true")
	if got := runningSubjects(tasks); len(got) != 0 {
		t.Errorf("an open watch: %v", got)
	}

	get("/denied")
	if i, ok := finishedTask(tasks, diag.Request, "GET /denied"); !ok || i.State != diag.Failed || i.Error != "403 Forbidden" || i.Context != "dev" {
		t.Errorf("refused: %+v (%v)", i, ok)
	}
}

func TestWaitingRequestsAreTasks(t *testing.T) {
	clock := newFakeClock()
	tasks := diag.NewTasks(clock.Now)
	s := newScheduler(clock, 1, 1)
	s.onWait = (&manager{opts: Options{Tasks: tasks}}).trackWaits("dev")
	if err := s.Wait(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := runningSubjects(tasks); len(got) != 0 {
		t.Errorf("a request sent at once: %v", got)
	}
	sent := make(chan error, 1)
	go func() { sent <- s.Wait(context.Background()) }()
	eventually(t, "the waiting request", func() bool {
		running, _ := tasks.List()
		return len(running) == 1 && running[0].Kind == diag.Queued && running[0].Context == "dev"
	})
	clock.Advance(2 * time.Second)
	if err := <-sent; err != nil {
		t.Fatal(err)
	}
	if got := runningSubjects(tasks); len(got) != 0 {
		t.Errorf("once sent: %v", got)
	}
}

func TestLoadsAndDiscoveryAreTasks(t *testing.T) {
	tasks := diag.NewTasks(time.Now)
	e := newTestEnv(t, realClock{}, Options{Tasks: tasks})
	cs := e.warm(t)
	if _, err := cs.kindsOf(true); err != nil {
		t.Fatal(err)
	}
	for _, want := range []diag.Work{{Kind: diag.Load, Subject: "pods"}, {Kind: diag.Load, Subject: "deployments.apps"}, {Kind: diag.Discovery}} {
		if i, ok := finishedTask(tasks, want.Kind, want.Subject); !ok || i.State != diag.Done || i.Context != testCtx {
			t.Errorf("%+v: %+v (%v)", want, i, ok)
		}
	}
}
