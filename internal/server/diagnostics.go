package server

import (
	"context"
	"log/slog"
	"strings"
	"time"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/types/known/timestamppb"

	ketuiv1 "ketui/gen/ketui/v1"
	"ketui/internal/diag"
)

// tasksEvery is the least time between two lists of tasks sent to a client: opening a Context
// changes them hundreds of times a second.
const tasksEvery = 250 * time.Millisecond

// WatchTasks sends the running and last finished tasks at once, then whenever they change.
func (s *Server) WatchTasks(ctx context.Context, _ *connect.Request[ketuiv1.WatchTasksRequest], stream *connect.ServerStream[ketuiv1.WatchTasksResponse]) error {
	changed, unsubscribe := s.opts.Tasks.Subscribe()
	defer unsubscribe()
	for {
		running, finished := s.opts.Tasks.List()
		if err := stream.Send(&ketuiv1.WatchTasksResponse{Running: taskMessages(running), Finished: taskMessages(finished)}); err != nil {
			return err
		}
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(tasksEvery):
		}
		select {
		case <-ctx.Done():
			return nil
		case <-changed:
		}
	}
}

// WatchLogs sends the kept log entries at once, then the new ones.
func (s *Server) WatchLogs(ctx context.Context, _ *connect.Request[ketuiv1.WatchLogsRequest], stream *connect.ServerStream[ketuiv1.WatchLogsResponse]) error {
	changed, unsubscribe := s.opts.Logs.Subscribe()
	defer unsubscribe()
	var last uint64
	for {
		entries := s.opts.Logs.Since(last)
		if len(entries) > 0 {
			last = entries[len(entries)-1].Seq
		}
		if err := stream.Send(&ketuiv1.WatchLogsResponse{Entries: logMessages(entries)}); err != nil {
			return err
		}
		select {
		case <-ctx.Done():
			return nil
		case <-changed:
		}
	}
}

var taskKinds = map[diag.Kind]ketuiv1.Task_Kind{
	diag.Load:      ketuiv1.Task_KIND_LOAD,
	diag.Discovery: ketuiv1.Task_KIND_DISCOVERY,
	diag.Request:   ketuiv1.Task_KIND_REQUEST,
	diag.Queued:    ketuiv1.Task_KIND_QUEUED,
}

var taskStates = map[diag.State]ketuiv1.Task_State{
	diag.Running:   ketuiv1.Task_STATE_RUNNING,
	diag.Done:      ketuiv1.Task_STATE_DONE,
	diag.Failed:    ketuiv1.Task_STATE_FAILED,
	diag.Cancelled: ketuiv1.Task_STATE_CANCELLED,
}

func taskMessages(tasks []diag.TaskInfo) []*ketuiv1.Task {
	out := make([]*ketuiv1.Task, len(tasks))
	for i, t := range tasks {
		out[i] = &ketuiv1.Task{
			Id: t.ID, Kind: taskKinds[t.Kind], Context: validText(t.Context), Subject: validText(t.Subject),
			Namespace: t.Namespace, MetadataOnly: t.MetadataOnly, Priority: t.Priority,
			State: taskStates[t.State], Error: validText(t.Error), Started: timestamppb.New(t.Started),
		}
		if !t.Ended.IsZero() {
			out[i].Ended = timestamppb.New(t.Ended)
		}
	}
	return out
}

func logMessages(entries []diag.LogEntry) []*ketuiv1.LogEntry {
	out := make([]*ketuiv1.LogEntry, len(entries))
	for i, e := range entries {
		attrs := make([]*ketuiv1.LogAttr, len(e.Attrs))
		for j, a := range e.Attrs {
			attrs[j] = &ketuiv1.LogAttr{Key: validText(a.Key), Value: validText(a.Value)}
		}
		out[i] = &ketuiv1.LogEntry{Seq: e.Seq, Time: timestamppb.New(e.Time), Level: logLevel(e.Level), Message: validText(e.Message), Attrs: attrs}
	}
	return out
}

func logLevel(l slog.Level) ketuiv1.LogEntry_Level {
	switch {
	case l >= slog.LevelError:
		return ketuiv1.LogEntry_LEVEL_ERROR
	case l >= slog.LevelWarn:
		return ketuiv1.LogEntry_LEVEL_WARN
	case l >= slog.LevelInfo:
		return ketuiv1.LogEntry_LEVEL_INFO
	default:
		return ketuiv1.LogEntry_LEVEL_DEBUG
	}
}

// validText makes text safe to send: protobuf refuses a message with invalid UTF-8, and errors quote
// what clusters answer.
func validText(s string) string { return strings.ToValidUTF8(s, "\uFFFD") }
