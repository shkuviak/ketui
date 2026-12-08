package server

import (
	"context"

	"connectrpc.com/connect"

	ketuiv1 "ketui/gen/ketui/v1"
)

// Compatible reports whether a client of the given version/protocol can use a Backend of the given
// version/protocol: protocols must be equal, and versions must match exactly unless either side is
// "dev" (or unknown).
func Compatible(backendVersion string, backendProtocol int32, clientVersion string, clientProtocol int32) bool {
	if backendProtocol != clientProtocol {
		return false
	}
	if backendVersion == "" || clientVersion == "" || backendVersion == "dev" || clientVersion == "dev" {
		return true
	}
	return backendVersion == clientVersion
}

func (s *Server) Hello(_ context.Context, req *connect.Request[ketuiv1.HelloRequest]) (*connect.Response[ketuiv1.HelloResponse], error) {
	return connect.NewResponse(&ketuiv1.HelloResponse{
		BackendVersion: s.opts.Version,
		Protocol:       s.opts.Protocol,
		Compatible:     Compatible(s.opts.Version, s.opts.Protocol, req.Msg.GetClientVersion(), s.opts.Protocol),
	}), nil
}
