package diag

import (
	"bytes"
	"errors"
	"log/slog"
	"slices"
	"strings"
	"testing"
)

func TestHandlerKeepsTheRecordAndPassesItOn(t *testing.T) {
	var out bytes.Buffer
	logs := NewLogs()
	log := slog.New(logs.Handler(slog.NewTextHandler(&out, nil)))

	log.Debug("hidden")
	log.With("context", "dev").WithGroup("req").Warn("slow", "path", "/api", slog.Group("tls", "ok", true), "err", errors.New("late"))

	got := logs.Since(0)
	if len(got) != 1 || got[0].Seq != 1 || got[0].Level != slog.LevelWarn || got[0].Message != "slow" || got[0].Time.IsZero() {
		t.Fatalf("entries: %+v", got)
	}
	want := []LogAttr{{"context", "dev"}, {"req.path", "/api"}, {"req.tls.ok", "true"}, {"req.err", "late"}}
	if !slices.Equal(got[0].Attrs, want) {
		t.Errorf("attrs: %v, want %v", got[0].Attrs, want)
	}
	if s := out.String(); !strings.Contains(s, "msg=slow context=dev req.path=/api") || strings.Contains(s, "hidden") {
		t.Errorf("passed on: %q", s)
	}
}

func TestLogsKeepTheLastEntries(t *testing.T) {
	logs := NewLogs()
	for range keepLogs + 3 {
		logs.add(LogEntry{})
	}
	all := logs.Since(0)
	if len(all) != keepLogs || all[0].Seq != 4 {
		t.Fatalf("%d entries from %d", len(all), all[0].Seq)
	}
	if last := logs.Since(keepLogs + 2); len(last) != 1 || last[0].Seq != keepLogs+3 {
		t.Errorf("last: %+v", last)
	}
	if none := logs.Since(keepLogs + 3); len(none) != 0 {
		t.Errorf("none: %+v", none)
	}
}
