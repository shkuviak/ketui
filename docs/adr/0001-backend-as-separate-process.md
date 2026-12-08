# 1. Backend runs as a separate local process behind a wire protocol

Date: 2026-12-08
Status: Accepted

## Context

KETUI should let users choose their Frontend (a keyboard-driven TUI first, other Frontends such as a 3D view later) while all of them share the same Kubernetes logic. That logic also has to be fast on large clusters, which means it keeps shared in-memory caches built from watches.

The alternatives were:
- a Go library linked into each Frontend, with a server mode added later
- a library and a server, both from the start
- a separate process that every Frontend talks to over a protocol

## Decision

The Backend is a separate local process. It speaks Connect-RPC, which is gRPC-compatible and can be called from a browser, with server-streaming for watches. Browsers can't open bidirectional Connect streams, so exec uses a WebSocket endpoint (`/ws/exec`) with the same authentication. It listens on `127.0.0.1`, for browser Frontends, and on a unix socket, for native Frontends. Every Frontend uses only this protocol.

Lifecycle: the Backend stays alive after the last Frontend disconnects. Each Context's watches are dropped after a per-Context idle timeout (10 minutes by default), and the process exits once no Context is warm. On connect, the Frontend and Backend check their versions match, and a mismatched Backend is restarted.

Local security: the HTTP listener requires a random session token, sent in the launch URL and then kept in a cookie. It also checks the `Origin` and `Host` headers, so other web pages cannot use the user's cluster credentials.

## Consequences

- Frontends can be written in any language, and they cannot depend on Backend internals.
- Several Frontends, or several TUI instances, can share one cache and one set of watches.
- Keeping the Backend alive between launches gives instant restarts, and several windows share one set of watches. The cost is memory held while the app is idle.
- We have to manage the process lifecycle: spawning it, checking versions match, and shutting it down.
- Each call crosses a process boundary, so the protocol must send compact data (Summaries) and not full objects.
- Browsers allow only 6 HTTP/1.1 connections per host, and the web Frontend keeps more server streams open than that. It therefore tunnels its Connect calls over one WebSocket, `/ws/rpc` (ADR 0003).
