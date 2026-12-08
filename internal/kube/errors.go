package kube

import "errors"

// Errors returned by Manager methods. internal/server can map them with errors.Is.
var (
	// ErrContextNotFound: the Context is not in kubeconfig.
	ErrContextNotFound = errors.New("context not found")
	// ErrKindNotFound: discovery does not know the kind.
	ErrKindNotFound = errors.New("kind not found")
	// ErrUnknownRelation: the Relation does not exist or does not apply to the kind.
	ErrUnknownRelation = errors.New("unknown relation")
	// ErrInvalidRequest: the request is malformed (missing selector, bad label selector...).
	ErrInvalidRequest = errors.New("invalid request")
	// ErrClosed: the Manager was closed.
	ErrClosed = errors.New("manager closed")
)
