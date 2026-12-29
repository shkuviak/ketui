package diag

import (
	"context"
	"log/slog"
	"slices"
	"sync"
	"time"
)

// keepLogs is how many log entries are kept.
const keepLogs = 2000

// LogEntry is one log line of the Backend.
type LogEntry struct {
	Seq     uint64 // 1, 2, 3…
	Time    time.Time
	Level   slog.Level
	Message string
	Attrs   []LogAttr
}

// LogAttr is one attribute of a LogEntry; the names of its groups come before its key (`group.key`).
type LogAttr struct{ Key, Value string }

// Logs keeps the last log entries.
type Logs struct {
	subscribers

	mu      sync.Mutex
	lastSeq uint64
	entries []LogEntry // oldest first
}

// NewLogs returns an empty log.
func NewLogs() *Logs { return &Logs{} }

// Handler returns a slog.Handler that keeps every record next handles, then passes it on.
func (l *Logs) Handler(next slog.Handler) slog.Handler { return &logHandler{logs: l, next: next} }

func (l *Logs) add(e LogEntry) {
	l.mu.Lock()
	l.lastSeq++
	e.Seq = l.lastSeq
	if len(l.entries) == keepLogs {
		l.entries[0] = LogEntry{} // let go of its strings
		l.entries = l.entries[1:]
	}
	l.entries = append(l.entries, e)
	l.mu.Unlock()
	l.notify()
}

// Since returns the kept entries that come after seq (0 = all of them), oldest first.
func (l *Logs) Since(seq uint64) []LogEntry {
	l.mu.Lock()
	defer l.mu.Unlock()
	i := slices.IndexFunc(l.entries, func(e LogEntry) bool { return e.Seq > seq })
	if i < 0 {
		return nil
	}
	return slices.Clone(l.entries[i:])
}

type logHandler struct {
	logs   *Logs
	next   slog.Handler
	prefix string    // of the open groups: "a.b."
	attrs  []LogAttr // of WithAttrs
}

func (h *logHandler) Enabled(ctx context.Context, level slog.Level) bool {
	return h.next.Enabled(ctx, level)
}

func (h *logHandler) Handle(ctx context.Context, r slog.Record) error {
	attrs := slices.Clone(h.attrs)
	r.Attrs(func(a slog.Attr) bool {
		attrs = appendAttr(attrs, h.prefix, a)
		return true
	})
	h.logs.add(LogEntry{Time: r.Time, Level: r.Level, Message: r.Message, Attrs: attrs})
	return h.next.Handle(ctx, r)
}

func (h *logHandler) WithAttrs(as []slog.Attr) slog.Handler {
	c := *h
	c.next = h.next.WithAttrs(as)
	c.attrs = slices.Clone(h.attrs)
	for _, a := range as {
		c.attrs = appendAttr(c.attrs, h.prefix, a)
	}
	return &c
}

func (h *logHandler) WithGroup(name string) slog.Handler {
	if name == "" {
		return h
	}
	c := *h
	c.next = h.next.WithGroup(name)
	c.prefix = h.prefix + name + "."
	return &c
}

// appendAttr adds an attribute, or each one of a group.
func appendAttr(out []LogAttr, prefix string, a slog.Attr) []LogAttr {
	v := a.Value.Resolve()
	if v.Kind() == slog.KindGroup {
		if a.Key != "" {
			prefix += a.Key + "."
		}
		for _, g := range v.Group() {
			out = appendAttr(out, prefix, g)
		}
		return out
	}
	if a.Key == "" {
		return out
	}
	return append(out, LogAttr{Key: prefix + a.Key, Value: v.String()})
}
