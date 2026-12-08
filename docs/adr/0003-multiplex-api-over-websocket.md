# 3. Multiplex the browser's API calls over one WebSocket

Date: 2026-12-08
Status: Accepted

## Context

The web Frontend talks to the Backend over plain HTTP on `127.0.0.1` (ADR 0001), so the browser speaks HTTP/1.1. Browsers allow only 6 concurrent HTTP/1.1 connections per host, and each Connect server stream holds one connection for as long as it is open.

A tab keeps many streams open at once: `ContextService.WatchContexts`, `StateService.WatchLayouts`, a `ResourceService.Watch` for the Primary Pane and each Linked Pane, `MetricsService.WatchMetrics`, `LogService.Logs`, and so on. Past 6, every further request queues behind them: new streams, unary calls and lazy JS chunk downloads. Nothing errors. The dock stays on "Opening logs…" and panes stay on "syncing…". The in-browser mock transport never touches the network, so the mock mode never showed this.

The alternatives were:
- **TLS and HTTP/2**: browsers only speak h2 over TLS, so the Backend would need a certificate for `127.0.0.1`. A self-signed one shows certificate warnings, and installing a local CA into the user's trust store is intrusive.
- **Host sharding** (`a.localhost`, `b.localhost`, …): each host gets its own 6 connections. This complicates the session cookie, the Host and Origin checks, and CORS. It also only raises the limit.
- **Fewer streams**: merge watches into one stream per tab. This couples unrelated features into one RPC and still breaks with several tabs or windows, which share the limit.

## Decision

The web Frontend tunnels every Connect call over one WebSocket, `GET /ws/rpc` (subprotocol `ketui.rpc.v1`), with the same authentication as every other API path. A small binary frame protocol multiplexes independent request/response streams over it (technical-specs §4.4).

On the Backend, each tunnelled stream becomes an in-process `*http.Request` served by the same Connect handler (with its interceptors) as plain HTTP. Its response writer turns writes into frames. In the browser, `muxFetch` is a `fetch`-compatible function passed to `createConnectTransport`, so the generated clients, the stores and their retry logic don't change. `muxFetch` uses plain `fetch` when the socket can't be opened.

Plain HTTP Connect stays available. The unix socket, native Frontends, the launcher and tests use it directly.

## Consequences

- A tab uses one connection for all its API traffic, plus `/ws/exec` per shell. Lazy chunks and other static files always have free connections.
- Streams share one TCP connection, so a large response delays the frames of other streams behind it (head-of-line blocking). On loopback this is negligible. Frames are capped at 1 MiB, and responses are sent in chunks of up to 256 KiB.
- When the socket drops, every in-flight call fails at once. The stores already reconnect with backoff, and `muxFetch` opens a new socket on the next call.
- Browser devtools show frames on one socket, not one request per call, which makes debugging less convenient. Without WebSocket, the plain-`fetch` fallback still works, but the connection limit applies again.
- The Backend keeps a second transport to secure and test. It reuses the security middleware, and it accepts only `/ketui.v1.*` paths.
