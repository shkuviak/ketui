package server

import (
	"fmt"
	"testing"

	"connectrpc.com/connect"

	"ketui/internal/kube"
)

func TestToConnectMapsKubeErrors(t *testing.T) {
	cases := map[error]connect.Code{
		fmt.Errorf("%w: %q", kube.ErrContextNotFound, "nope"): connect.CodeNotFound,
		kube.ErrKindNotFound:    connect.CodeNotFound,
		kube.ErrUnknownRelation: connect.CodeInvalidArgument,
		kube.ErrInvalidRequest:  connect.CodeInvalidArgument,
		kube.ErrClosed:          connect.CodeUnavailable,
	}
	for in, want := range cases {
		if got := connect.CodeOf(toConnect(in)); got != want {
			t.Errorf("%v: got %v, want %v", in, got, want)
		}
	}
}
