package kube

import "context"

// Priority says how soon a request to a cluster is needed.
type Priority int

const (
	// PriorityUser is what the user is waiting for: first rows, an opened object, an action.
	// A request has it unless its context says otherwise.
	PriorityUser Priority = iota
	// PriorityView is what completes the current view: its cluster-wide list, linked Panes, usage.
	PriorityView
	// PriorityBackground is what nobody looks at yet. It is held while a PriorityUser request runs.
	PriorityBackground
)

func (p Priority) String() string {
	switch p {
	case PriorityUser:
		return "user"
	case PriorityView:
		return "view"
	default:
		return "background"
	}
}

type priorityKey struct{}

// WithPriority gives a priority to the requests made with the context.
func WithPriority(ctx context.Context, p Priority) context.Context {
	return withPriorityFunc(ctx, func() Priority { return p })
}

// withPriorityFunc is WithPriority for a priority that changes: it is read again while the request
// waits.
func withPriorityFunc(ctx context.Context, p func() Priority) context.Context {
	return context.WithValue(ctx, priorityKey{}, p)
}

func priorityFunc(ctx context.Context) func() Priority {
	if p, ok := ctx.Value(priorityKey{}).(func() Priority); ok {
		return p
	}
	return func() Priority { return PriorityUser }
}
