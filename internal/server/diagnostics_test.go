package server

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"testing"

	"connectrpc.com/connect"

	ketuiv1 "ketui/gen/ketui/v1"
	"ketui/gen/ketui/v1/ketuiv1connect"
	"ketui/internal/diag"
)

func TestWatchTasks(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	pods := h.srv.opts.Tasks.Begin(diag.Work{Kind: diag.Load, Context: "dev", Subject: "pods", Namespace: "a", MetadataOnly: true})

	stream, err := ketuiv1connect.NewDiagnosticsServiceClient(h.bearer(), h.http.URL).WatchTasks(ctx, connect.NewRequest(&ketuiv1.WatchTasksRequest{}))
	if err != nil {
		t.Fatal(err)
	}
	if !stream.Receive() {
		t.Fatal(stream.Err())
	}
	msg := stream.Msg()
	if len(msg.Running) != 1 || len(msg.Finished) != 0 {
		t.Fatalf("first list: %v", msg)
	}
	if r := msg.Running[0]; r.Kind != ketuiv1.Task_KIND_LOAD || r.State != ketuiv1.Task_STATE_RUNNING || r.Context != "dev" ||
		r.Subject != "pods" || r.Namespace != "a" || !r.MetadataOnly || r.Started == nil || r.Ended != nil {
		t.Errorf("running: %v", r)
	}

	pods.End(errors.New("bad \xff byte"))
	if !stream.Receive() {
		t.Fatal(stream.Err())
	}
	msg = stream.Msg()
	if len(msg.Running) != 0 || len(msg.Finished) != 1 {
		t.Fatalf("second list: %v", msg)
	}
	if f := msg.Finished[0]; f.State != ketuiv1.Task_STATE_FAILED || f.Error != "bad \uFFFD byte" || f.Ended == nil {
		t.Errorf("finished: %v", f)
	}
}

func TestWatchLogs(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	log := slog.New(h.srv.opts.Logs.Handler(slog.NewTextHandler(io.Discard, nil)))
	stream, err := ketuiv1connect.NewDiagnosticsServiceClient(h.bearer(), h.http.URL).WatchLogs(ctx, connect.NewRequest(&ketuiv1.WatchLogsRequest{}))
	if err != nil {
		t.Fatal(err)
	}
	if !stream.Receive() || len(stream.Msg().Entries) != 0 {
		t.Fatalf("first message: %v %v", stream.Msg(), stream.Err())
	}
	log.Warn("slow", "context", "dev")
	if !stream.Receive() {
		t.Fatal(stream.Err())
	}
	got := stream.Msg().Entries
	if len(got) != 1 || got[0].Seq != 1 || got[0].Level != ketuiv1.LogEntry_LEVEL_WARN || got[0].Message != "slow" ||
		len(got[0].Attrs) != 1 || got[0].Attrs[0].Key != "context" || got[0].Attrs[0].Value != "dev" {
		t.Errorf("entries: %v", got)
	}
}
