# KETUI — Technical Specs

How the product described in [user-specs.md](user-specs.md) is built. Decisions are in [docs/adr](../docs/adr) and terms in [GLOSSARY.md](../GLOSSARY.md).

## 1. Repository layout and who owns what

```
proto/ketui/v1/*.proto       API contract (source of truth)              — shared, change only with sign-off
gen/                         generated Go (buf generate)                 — never hand-edit
web/src/gen/                 generated TS (buf generate)                 — never hand-edit
internal/kube/               cluster engine: clients, cache, Summaries, Relations, graph
  contract.go                Go contract between kube and server        — shared, change only with sign-off
internal/config/             ~/.config/ketui: config.yaml, layouts.yaml, state.json
internal/server/             HTTP + Connect handlers, security, ops (apply/delete/scale/restart/logs/exec/metrics)
internal/diag/               what the Backend is doing: ongoing tasks and last logs, in memory
internal/daemon/             runtime dir, launcher (spawn/reuse/restart), idle shutdown
cmd/ketui/                   main: `ketui` (launcher) and `ketui serve` (Backend)
web/                         React + Vite Frontend; web/embed.go embeds web/dist into the binary
Makefile                     gen, web, build, test, dev
```

Module path: `ketui`. Go 1.25. Node 20 + pnpm.

## 2. Build and dev

- `make gen`: runs `buf generate`, which writes Go to `gen/` and TS (protoc-gen-es v2, which includes service descriptors) to `web/src/gen/`.
- `make web`: runs `pnpm -C web build`, which writes `web/dist`.
- `make build`: runs `make web`, then `go build -o bin/ketui ./cmd/ketui`. The `web` Go package does `//go:embed all:dist`.
- `make dev`: runs `ketui serve --dev --port 7787` and `pnpm -C web dev` (port 5173) side by side. Vite proxies `/ketui.v1.*` and `/ws/*` to `127.0.0.1:7787`. In `--dev` mode the Backend also accepts `Origin: http://localhost:5173` (and Vite's Host). The token is still required: the Vite proxy reads it from `backend.json` and sends it as `Authorization: Bearer`. Any local process can forge an Origin header, so it never replaces the token.
- `VITE_MOCK=1 pnpm -C web dev`: the Frontend uses an in-browser mock transport (`createRouterTransport`) with generated fake data. No Backend or cluster is needed.

## 3. Processes and lifecycle

**Runtime dir**: `$XDG_RUNTIME_DIR/ketui/`, falling back to `~/.cache/ketui/run/`, with mode 0700. It contains:
- `backend.json`: `{pid, port, token, version, started, kubeconfig, kubeconfigDesc}`, mode 0600. `kubeconfig` is the Backend's `kube.Sources.Key` (§6.1)
- `ketui.sock`: the unix socket, mode 0600
- `backend.lock`: a flock, held by the running Backend
- `open.html`: the launcher's redirect page (mode 0600), see below

**`ketui` (launcher)**:
1. Read `backend.json`. If the pid is alive, call `SystemService.Hello` over the socket.
2. If the Backend answers and is compatible, ask it for a login code (`SystemService.NewLoginCode`, socket only) and open `http://127.0.0.1:<port>/?code=<code>`. With `--no-open`, print the URL instead (the desktop app reads it from stdout).
   - The browser is not given that URL on its command line, which other users can read (`ps`, `/proc`): the launcher writes `open.html`, a page that redirects to it, and opens that file. It opens the URL directly on Windows, where command lines are private, and on Linux when the `text/html` handler is a snap or flatpak browser, which can't read the runtime dir (Ubuntu's Firefox). The single-use, short-lived code is what protects those.
   - If its `kubeconfig` key differs from the one this shell would give a new Backend (another `$KUBECONFIG`, `--kubeconfig` or `--kubeconfig-dir`), it is still reused, with a warning on stderr that suggests `--restart`.
   - `--restart` skips the reuse: a running Backend is stopped as in step 3, so the new one gets this shell's environment.
3. Otherwise, if a Backend is running, send it SIGTERM and wait up to 3s, then SIGKILL. Spawn `ketui serve` detached (setsid, stdio sent to `~/.cache/ketui/backend.log`). Wait up to 5s for `backend.json` to show the new pid, then continue from step 2.

**`ketui serve` (Backend)**:
- Takes the flock; if it's held, exits with code 3.
- Listens on `127.0.0.1:<port>` (`--port`, default 7787; if that's busy, a random free port) and on the unix socket. The Backend logs a warning when it uses another port, and the launcher that started it prints one: the program on the usual port receives the requests, and the session cookie, of KETUI tabs left open there.
- Writes `backend.json` atomically.

**Idle shutdown**: every 30s the Backend checks three conditions:
- (a) no client is connected: no open server-stream or WebSocket (including `/ws/rpc` and its streams), and no unary call in the last 60s
- (b) `kube.Manager.ActiveContexts()` is empty
- (c) no port-forward is running (`Server.ActivePortForwards()`: FAILED ones don't count; §7.1)

If all hold, it shuts down cleanly and removes `backend.json` and the socket. On any shutdown the Backend stops every port-forward first (`Server.Close`). Each Context goes cold `ContextIdle` seconds (default 600) after its last Watch ended. While a browser tab is open it keeps a `ContextService.WatchContexts` stream open, which counts as a connected client.

**Versions**: `version` comes from ldflags (`-X ketui/internal/daemon.Version=…`, default `dev`). The builds (Taskfile, Makefile, the desktop sidecar and Docker build) set it from git with `cmd/version` (`internal/version`), as semver. A clean checkout of a `vX.Y.Z` tag gives `X.Y.Z`. Otherwise it is `<next>-dev.<commits since the tag>+g<commit>`, plus `.dirty.<UTC time>` for uncommitted changes. `<next>` is the last tag bumped by the Conventional Commits since it: breaking is major (minor before 1.0), `feat` is minor, anything else is patch. With no tag yet the base is 0.0.0. `task release` tags `v<next>`. Installers take the plain `X.Y.Z`. A `dev` build takes its version from its VCS stamp (`debug.ReadBuildInfo`): `dev-<first 12 chars of vcs.revision>`, plus `-dirty-<binary mtime, UTC>` when `vcs.modified` is set. A rebuilt binary therefore restarts the older Backend. It stays plain `dev` when there is no stamp (`go test`, `go run`). `protocol` is an integer constant, `2` (2: login codes). The Backend is compatible when `protocol` is equal; versions only need to match exactly when neither side is plain `dev`.

## 4. Network surface (HTTP on 127.0.0.1)

| Path | What |
|---|---|
| `/` and static assets | the embedded SPA (`index.html` is the fallback for unknown paths, but a missing file under `assets/` is a 404) |
| `/ketui.v1.<Service>/<Method>` | Connect handlers (Connect, gRPC and gRPC-Web protocols, all enabled) |
| `/ws/exec` | exec WebSocket (§4.3) |
| `/ws/rpc` | Connect calls multiplexed over one WebSocket (§4.4); the web Frontend's transport |
| `/healthz` | `ok` (no auth) |

### 4.1 Security (every path except `/healthz` and static assets)
- **Host check**: `Host` must be `127.0.0.1:<port>` or `localhost:<port>`, otherwise 403 (blocks DNS rebinding).
- **Origin check**: if an `Origin` header is present, it must be `http://127.0.0.1:<port>` or `http://localhost:<port>` (plus `http://localhost:5173` in `--dev` mode), otherwise 403.
- **Session**:
  - The token in `backend.json` is for programs only (`Authorization: Bearer <token>`, e.g. the Vite dev proxy). It never goes in a URL or a cookie.
  - Browsers sign in with a **login code**: random, single-use, valid 2 minutes (`LoginCodeTTL`), given only over the unix socket. `GET /?code=<code>` spends it, creates a random session ID, sets the cookie `ketui_session=<id>; HttpOnly; SameSite=Strict; Path=/` and redirects (302) to `/`. A spent or expired code gets a 401 page that says to run `ketui` again; a browser that already has a valid session is just redirected to `/`.
  - Sessions live in memory, so they end with the Backend. At most 64 are kept (the oldest goes first) and at most 16 unspent codes. Codes and session IDs are stored as SHA-256 hashes.
  - API and WebSocket requests need a session cookie or the bearer token, otherwise 401.
  - Static assets need no auth, but they contain no data.
  - Tokens are compared in constant time.
- The unix socket requires no token; filesystem permissions protect it.
- **Headers**: every response on the TCP listener, static assets included, has `Content-Security-Policy: frame-ancestors 'none'`, `X-Frame-Options: DENY` and `X-Content-Type-Options: nosniff`. `SameSite` ignores ports, so without them a page on another port of `127.0.0.1`, such as a port-forwarded pod's, could frame a signed-in KETUI.

### 4.2 Connect
- Unary and server-streaming only, so browsers can use them.
- Errors use Connect codes:
  - `PermissionDenied`: RBAC denied, or the Context is read-only
  - `FailedPrecondition`: confirmation required or wrong (message `confirmation required`)
  - `NotFound`
  - `Unavailable`: cluster unreachable, or no metrics-server
  - `Unauthenticated`: kube credentials expired
- A stale edit is **not** an error: `ApplyResponse.conflict=true`.

### 4.3 Exec WebSocket
Browsers can't do bidirectional Connect streams, so exec uses a WebSocket. This refines ADR 0001.

**Pre-flight**: before opening the WebSocket the Frontend calls `ResourceService.CheckExec{ref, container}` (§7). If `allowed=false` it shows `reason` and doesn't connect; if `needs_confirmation` it asks for the type-the-name confirmation first and sends it as `confirm`. The WebSocket still enforces protection itself (below).

`GET /ws/exec?context=&namespace=&pod=&container=&cmd=<url-encoded JSON array>&confirm=<name>&attach=1` with subprotocol `ketui.exec.v1`.
- `attach=1` attaches to the container's own process (`pods/attach`, `PodAttachOptions`) instead of running `cmd`; `container` is then required. It is used for debug containers (§7.5), whose pre-flight is `DebugService.Debug` itself, not `CheckExec`. When an attach session ends, however it ends, the Backend deletes the pod if it carries the label `ketui.dev/debug=throwaway`, and never any other pod.
- If `cmd` is empty, the Backend runs `["/bin/sh","-c","command -v bash >/dev/null 2>&1 && exec bash || exec sh"]`.
- In a Protected Context, `confirm` must equal the pod name. In a read-only Context, the request is refused. Either refusal is sent as a status frame, then the socket is closed.
- Frames are binary. The first byte is the channel:
  - client → server: `0` stdin bytes; `4` resize, JSON `{"cols":N,"rows":N}`
  - server → client: `1` stdout (TTY, so stderr is merged); `3` status, JSON `{"exitCode":N,"error":"..."}`, after which the server closes the socket
- The Backend uses `remotecommand.NewWebSocketExecutor` (falling back to SPDY) with `tty=true`.
- The session ends when either side closes.

### 4.4 RPC WebSocket (`/ws/rpc`)
Browsers allow only 6 HTTP/1.1 connections per host, and a tab keeps more server streams open than that, so the web Frontend tunnels every Connect call over one WebSocket (ADR 0003). Plain HTTP Connect (§4.2) stays available, and the unix socket uses it.

`GET /ws/rpc` with subprotocol `ketui.rpc.v1` has the same Host, Origin and session checks as every API path (§4.1). If the subprotocol is missing, the server closes the socket with 1008.

**Frames** are binary: `[type u8][stream id u32 big-endian][payload]`. The client picks the ids, which must be unique among its open streams.

| Type | Direction | Payload |
|---|---|---|
| `0x01` OPEN | client → server | JSON `{"method":"POST","path":"/ketui.v1.<Service>/<Method>","headers":{"name":["value"]}}` |
| `0x02` DATA | client → server | request body bytes |
| `0x03` END | client → server | none; the request body is complete |
| `0x04` CANCEL | client → server | none; the server cancels the stream's context and sends nothing more for it |
| `0x11` HEADERS | server → client | JSON `{"status":200,"headers":{…}}`, once, before any DATA |
| `0x12` DATA | server → client | response body bytes |
| `0x13` END | server → client | none, or JSON `{"trailers":{…}}` when the handler set HTTP trailers |
| `0x14` ERROR | server → client | UTF-8 message. The stream failed outside HTTP (refused, too many streams, body too large); nothing follows for it |

- Each stream becomes an in-process HTTP request (`POST <path>`, with the OPEN headers and the DATA bytes as its body). The same Connect handler and interceptors serve it as on plain HTTP, so statuses, errors and the Connect protocol's own framing are unchanged. With the Connect protocol, unary trailers are `trailer-*` headers and stream trailers are in the end-of-stream envelope, so connect-web never needs END's trailers.
- Only `/ketui.v1.*` paths are accepted. Other paths get ERROR.
- Limits: 256 concurrent streams per socket, 1 MiB per frame (larger frames close the socket), and 32 MiB of request body per stream. Response DATA frames carry at most 256 KiB.
- Frames of one stream arrive in order. Frames of different streams are interleaved.
- When the socket closes, every stream's context is cancelled. The client fails every in-flight call (the stores' retry and backoff reopen them) and opens a new socket on the next call.
- Activity (§3): an open `/ws/rpc` counts as a connected client, and each stream counts as an in-flight API request.
- Client (`web/src/api/mux.ts`): `muxFetch` is a `fetch`-compatible function given to `createConnectTransport`. It opens the socket lazily, honours `AbortSignal` by sending CANCEL, and returns a `Response` whose body stream is fed by DATA frames. If the socket can't be opened, or the server doesn't select the subprotocol, it uses plain `fetch`, and it retries the socket after 3s.

## 5. Config and state (`internal/config`)

Directory: `$XDG_CONFIG_HOME/ketui/`, falling back to `~/.config/ketui/`. All files are watched with fsnotify and reloaded live; a write the Backend made itself doesn't trigger a reload.

Each file is a `document` (`document.go`), which knows only how to parse and encode it. They all follow the same rules:
- An invalid file keeps the last valid value (the defaults if there was none since the start), and the error is reported until the file is valid again.
- A change re-reads the file first, so an edit made by hand is never lost, and is refused (`FailedPrecondition`) while the file is invalid. Only `state.json` is replaced whatever it holds: the Frontend can always start again.
- Subscribers are told when the value or the error changes.

**`config.yaml`**
```yaml
protectPattern: "prod"        # regex, matched against the Context name; default "prod"
contextIdleSeconds: 600
contexts:
  prod-eu: { protected: true }  # overrides protectPattern
  staging: { readOnly: true }   # also Protected, as long as it is read-only
  dev: { accent: teal }         # protectPattern still decides
```
- Each setting stands alone; one that is absent has no effect on the others.
- `UpdateContext` changes only the fields it is given, and removes an entry left without settings. `SetProtectPattern` refuses an invalid regex with `InvalidArgument`. Both rewrite the file, so its comments are lost.
- `WatchContexts` sends the result: the settings in each `ContextInfo`, `protect_pattern`, and `settings_error` while the file is invalid. The Frontend shows the error in a toast and in the settings. Until it is fixed, a Backend started with a broken file protects Contexts by the default pattern only.
- `accent` is a colour name of the Frontend's palette. The Backend doesn't interpret it, and the Frontend ignores a name it doesn't know.

**`state.json`**: `{"ui": <ui_state_json string>}`, written atomically. The Frontend owns the content (§8.4).

**`commands.yaml`**: custom commands (§7.2). Missing means only the built-in presets apply.

### 5.1 Layouts (`layouts.yaml` v2, user-specs §16)

```yaml
version: 2
layouts:
  - kind: { group: apps, kind: Deployment }    # kind: {} = default Layout
    presets:
      - name: overview
        root:
          split: row                # row = side by side, column = stacked
          sizes: [60, 40]           # percentages; normalised to sum 100
          children:
            - pane: { id: main, view: primary, sort: { column: name } }
            - split: column
              sizes: [50, 50]
              children:
                - pane: { id: pods, view: relation, relation: pods, columns: [name, status, restarts, age] }
                - pane: { id: logs, view: logs, source: pods }
```

**Pane Views**: `primary`, `relation` (needs `relation`), `containers` (a pod's containers, the current Pod detail view), `logs`, `yaml`, `describe`, `graph`, `metrics`. A terminal is not a Pane View.

**Sources.** `source` is the id of another Pane in the same preset. Omitted = the nearest *table* Pane (`primary`, `relation`, `containers`) before it in depth-first order; for the first Linked Pane that is the Primary Pane. A `containers` source gives a container selection, which a following `logs` Pane uses as the container. `drives_next` stays in the API: it is derived as "some other Pane has this Pane as its source" and is ignored when read from v2 files.

**Validation** (`internal/config`, shared by load and Save): exactly one `primary`; ids unique and non-empty (load assigns `p1, p2…` to missing ids); `relation` known to the engine's relation names for `relation` views; `source` exists, isn't itself, and sources form no cycle; splits have ≥2 children and `len(sizes) == len(children)`, every size > 0; at most 8 Panes per preset; preset names unique per kind, `[a-z0-9-]{1,32}`. Errors name the kind, preset and path (`apps/Deployment preset "debug": pane "logs": unknown source "pod"`). An invalid file on load keeps the previous Layouts; `GetLayoutsResponse.load_error` carries the reason (pushed by `WatchLayouts`, cleared by a valid edit or a save) and the Frontend shows it as an error toast. Save returns `InvalidArgument`. The Primary Pane can't have a `source`. `sizes` and `view` are required; `title` is optional (the Frontend derives it from the view/relation).

**Sources from a `containers` Pane.** Its selection is a container of the pod; a `logs` Pane following it uses that container, and every other view following it takes the pod itself (so the Pod presets' `events` show the pod's events).

**v1 files** (`panes:` lists, no `version`) load as one preset named `default`: a row split `[60, 40]` with the Primary Pane on the left and a column of the v1 panes (equal sizes) on the right, sources chained by the v1 `drivesNext` rules (a pane's source is the nearest earlier pane with `drivesNext`, else the Primary Pane). Saving writes the whole file as v2.

**Merging.** For each kind, built-in presets come first in their order; a user preset with the same name as a built-in replaces it (`overridden: true`); other user presets follow in file order. `DeleteLayoutPreset` on an overridden built-in removes the override; on a built-in that isn't overridden it returns `FailedPrecondition`. Writes are atomic (temp + rename), keep any unknown top-level keys, and don't trigger the file watcher reload; `WatchLayouts` subscribers get the new set.

**Built-in presets** (the Go and mock definitions must match; `P` = Primary Pane, sizes in %):

| Kind | `overview` (default) | `debug` |
|---|---|---|
| apps/Deployment, StatefulSet, DaemonSet, ReplicaSet | P 60 \| (pods 55 / events 45) | P 45 \| (pods 35 / logs[src pods] 65) |
| v1/Pod | P 60 \| (containers 50 / events 50) | P 45 \| (containers 25 / logs[src containers] 50 / events 25) |
| v1/Service | P 60 \| (pods 55 / events 45) | P 45 \| (pods 35 / logs[src pods] 65) |
| v1/Node | P 60 \| (pods 55 / events 45) | P 45 \| (pods 50 / metrics 50) |
| v1/ConfigMap, v1/Secret | P 60 \| pods | – |
| v1/PersistentVolumeClaim | P 60 \| (pods 50 / pv 50) | – |
| batch/Job | P 60 \| (pods 55 / events 45) | P 45 \| (pods 35 / logs[src pods] 65) |
| batch/CronJob | P 60 \| (owned 55 / events 45) | – |
| autoscaling/HorizontalPodAutoscaler | P 60 \| (target 35 / events 65) | – |
| gateway.networking.k8s.io/HTTPRoute, GRPCRoute, TLSRoute | P 60 \| (policies 40 / backends 25 / events 35) | – |
| default (empty kind) | P 60 \| (owned 55 / events 45) | – |

`|` = row split, `/` = column split. No built-in Pane sets an explicit source, so each follows the nearest earlier table Pane: `events` under `pods` shows the selected pod's events, as in v1.

## 6. Cluster engine (`internal/kube`)

The contract is `internal/kube/contract.go`.

### 6.1 Clients
- **Kubeconfig sources** (`sources.go`):
  - `--kubeconfig PATH` reads only that file.
  - Otherwise, in this order:
    - the files of `$KUBECONFIG`, unless `KUBIE_ACTIVE` is set: in a kubie shell `$KUBECONFIG` is kubie's temporary one-Context file;
    - every file of the kubeconfig directory (`--kubeconfig-dir`, default `~/.kube`) matching the include globs: `configs.include` / `configs.exclude` of `<dir>/kubie.yaml` when it has an include list, else kubie's defaults `config`, `*.yml`, `*.yaml`, `configs/*.y{a,}ml`, `kubie/*.y{a,}ml`. `kubie.yaml` itself is always excluded. Globs are sorted, `~` expanded, relative globs are relative to the directory.
- **Merging** (`loadFiles`): each file is loaded on its own with relative paths resolved against it.
  - A Context name already loaded from an earlier file is skipped, with a warning in the Backend log.
  - A cluster or user whose name is taken by a different definition is renamed `<name>@<file>` (k3s and kind files all name theirs `default`), so every Context keeps its own cluster and credentials.
  - An unreadable file is skipped with a warning. `current-context` is the first file's that names a loaded Context.
  - Refreshed credentials are persisted to the Context's own file, unless its user was renamed.
- Watched with fsnotify: the directories of the files and of the include globs, so a new matching file, an edit, or a `kubie.yaml` change reloads. A reload emits a `ContextEvent`.
- **Request scheduler** (`scheduler.go`, `priority.go`): each Context has one `rest.Config`, whose rate limiter (`QPS=20, Burst=40`) serves the highest priority first, then the oldest request. The priority travels in the request's `context`:

  | Priority | Requests |
  |---|---|
  | `PriorityUser` (the default) | what the user waits for: early rows, namespaces, an opened object, actions, logs |
  | `PriorityView` | what completes the view: the informers it uses, pods and namespaces, usage polling |
  | `PriorityBackground` | the core kinds nobody opened yet, Prefetch |

  - Background requests are held while a user's request has no answer yet, and 100ms after it. A request that hangs holds them for 3s at most, and no request is held longer than that.
  - A request that was sent is never interrupted.
  - An informer moves from background to view when a Watch asks for it, even while its request is waiting.
- Discovery has its own limiter (`QPS=50, Burst=300`, as kubectl): with one request per API group, it would otherwise hold up the lists.
- **Two connections** (`bulkClients` in `clients.go`): the informers have a connection of their own. HTTP/2 would put every request of a Context on one, and megabytes of a whole-cluster list, already in the socket's buffer, would go before the rows the user waits for.
- Discovery is cached in memory with a 10-minute TTL; older results are used while a new run goes on in the background. It waits for every API group, so nothing that opens a kind waits for it:
  - **Built-in kinds** (`builtins` in `kinds.go`) resolve without it. `ResourceService.ListBuiltinKinds` sends them (columns and capabilities included) without asking a cluster.
  - They include the standard kinds of Kubernetes 1.23 and later (HorizontalPodAutoscaler, NetworkPolicy, RBAC…). Once discovery says that a cluster only serves another version, that one is used.
  - **Any other kind** is looked up alone (`kindlookup.go`): its API group, then its CRD for the `additionalPrinterColumns` (`kindcolumns.go`). `ResourceService.GetKind` sends it, and the Frontend asks for it when a Pane opens the kind (`loadKind`).
  - The CRDs are never all listed: with their schemas they can be tens of MB. So `ListKinds` has only the age column for the custom kinds not opened yet.
  - `ctxState.find(ref, how)` is the one way to look a kind up. `how` says how far to go for an unknown one: `knownOnly` never asks the cluster (the object of an event), `askOnce` asks for that kind alone, `searchAgain` runs discovery again (a kind the user names).
- **Kind capabilities** (`Kind.capabilities`, `internal/kube/capabilities.go`): what KETUI can do with a kind's objects, decided once here and sent with `ListKinds`. The known kinds have fixed capabilities (logs, exec, debug, restart, port-forward, node maintenance, CronJob, open URL, decode). Scale follows the `scale` subresource that discovery lists, so a custom resource with one (an Argo Rollout) can be scaled. The Frontend offers an action only when its kind lists the capability (`store/capabilities.ts`); no kind name is matched in the Frontend for this. A Pane shows its rows once their kind is known in its Contexts, so a row's actions are known as soon as it is shown: at once for a built-in kind (`ListBuiltinKinds`), with `GetKind` for any other, with discovery for rows of mixed kinds (`kindSettled`, `store/cluster.ts`).

### 6.2 Cache
- There's one **dynamic informer** per (Context, GVR), watching all namespaces. The namespace scope is applied in memory.
  - Exception: on large clusters (more than `LargeClusterPods` pods), `events` gets one informer per namespace in scope. So it does until the pods are counted, so that a Watch of events doesn't wait for them.
- Informers use client-go's default initial list and a resync of 0.
- **Early rows** (`firstpage.go`): when a kind Watch opens before its informer has synced, the Backend also lists the objects in its scope (label selector included), page by page, and sends them as ADDED.
  - Namespaces in scope: every page (100 objects, then 500 at a time). The Watch then sends SYNCED without waiting for the rest of the cluster.
  - All namespaces: every page too when the API server says that at most 2,000 objects are left after the first 100 (`remainingItemCount`). Else the first 100 only, as the informer is already reading the rest, and SYNCED comes with the informer.
  - Once the informer syncs, the Watch sends only what differs from the early rows (ADDED, MODIFIED, DELETED), then changes as they happen.
  - They are best-effort: when a page fails, the rows and the STATUS come from the informer. Related Watches have none.
- **Prefetch** (`prefetch.go`, `ResourceService.Prefetch`): the last first page of each kind and scope is remembered for 5 minutes, and a Watch that has to load its kind shows it at once, then corrects it before SYNCED.
  - Once a Tab shows its rows, the Frontend (`usePrefetch.ts`) names the kinds opened lately in that Context, then the built-in ones; the Command Bar names the highlighted kind.
  - The Backend reads their first pages one request at a time, without starting an informer, for up to 40 kinds and 3 namespaces, and never on a cold Context.
- **Namespaces** (`namespaces.go`) come from their informer, which starts with the pods' one. The Frontend asks for them when a Tab opens and keeps the last list in the browser's storage.
- **Load times** are in the Backend log, per Context: `kinds discovered`, `first rows sent`, `scope listed` and `kind synced`, each with `took`.
- **Core kinds**, loaded in the background once a Context is warm (on its first Watch):
  - Pods and namespaces start at once. The others follow in the order of `builtins`, while no other kind is loading (`coreload.go`).
  - A core kind that a Watch asks for starts `LazyKindDelayMs` later, before its turn: the early rows go first.
  - The kinds are:
    - pods, events (core `v1` Events), nodes, namespaces, services, configmaps and secrets (metadata only), persistentvolumeclaims
    - deployments, replicasets, statefulsets, daemonsets, jobs, cronjobs
- **Lazy kinds** start `LazyKindDelayMs` after a Watch asks for them, and only if that Watch is still open. They stop `LazyKindIdle` seconds after their last Watch.
- A Context goes **cold** `ContextIdle` seconds after its last Watch: all of its informers stop.
- **Secrets and ConfigMaps** (`metadataOnly` in `kinds.go`): a metadata-only informer (`metadatainformer`). Their Summaries never contain data (so no key count), and only `GetObject` fetches the full object, live. Secrets so that their content is never read; ConfigMaps because it can be large.
- **`owned` candidates** (§6.4): metadata-only lazy informers, keyed apart from a kind's full informer (both may run). They follow the lazy-kind rules (delay, idle stop, shared). Their Summaries are Generic Summaries built from metadata only (name, namespace, age, owners, labels; health UNSPECIFIED). They never feed a kind Watch, Search or `findObject`.
- **Owner-kind map** (per Context, kept while the Context exists): every informer records, for each ownerReference it sees, owner `(group, Kind)` → the dependent's GVR.
- **Denied lists**: a non-core informer whose list/watch is FORBIDDEN or NOT_FOUND marks its GVR denied for 10 minutes; a denied metadata candidate is stopped at once.
- **Indexes** on every informer:
  - `owner-uid`
  - for pods: `node-name`, plus `volume:<kind>/<ns>/<name>` for every ConfigMap, Secret or PVC the pod uses: mounted (projected sources included), read by a container's environment (`envFrom` `configMapRef`/`secretRef`, `env.valueFrom` `configMapKeyRef`/`secretKeyRef`; init and ephemeral containers too), or listed in `imagePullSecrets`
  - for events: `involved-uid`
- Summaries are computed when an object changes and kept in a map by uid, so a Watch never re-summarises.

### 6.2.0 Live views

Every stream over the cache (a kind, a Relation, the Graph, Problems) is a `liveView` (`live.go`) run by the same loop, `live.run`:

- It leases the informers that the view reads, computes the view, and computes it again (debounced) when one of them changes.
- A view only says how to start, what to send first and on a change, and what to do when its Context is dropped.
- Its leases (`leases.go`) say what it `needs` before it can show anything, what is `named` in it, and what is `soft` (only completes it). They are loaded in that order. What finishes loading while the view is computed may have been read too early, so the view is computed again before it is called complete (`live.read`).
- A view never waits for a kind it only might read: listing a workload's pods needs no right on the other kinds of owners.

### 6.2.1 Search
`Manager.Search` (→ `ResourceService.Search`, used by the Command Bar) matches resource names in the Summaries of every **running** informer of the Context. It never starts an informer and never warms a Context: a cold Context returns nothing, a lazy kind that isn't running contributes nothing.
- Events are skipped (their names derive from the involved object).
- Namespaced kinds are limited to `namespaces` (empty = all); cluster-scoped kinds always match.
- Case-insensitive, ranked exact > prefix > substring > subsequence, then shorter name, name, kind, namespace.
- `limit` defaults to 50.

### 6.3 Summaries and health

Health rules:

| Kind | Rules |
|---|---|
| Pod | Running and all ready → OK<br>Pending, ContainerCreating or not ready → PROGRESSING<br>CrashLoopBackOff, ImagePullBackOff, Err*, Failed or OOMKilled → ERROR<br>Succeeded → OK<br>more than 5 restarts → WARNING |
| Workloads | ready = desired → OK<br>a rollout in progress → PROGRESSING<br>0 ready with desired > 0 → ERROR<br>otherwise → WARNING |
| Node | Ready → OK<br>NotReady → ERROR<br>pressure conditions → WARNING |
| Event | Warning → WARNING<br>otherwise OK |
| PVC | Bound → OK<br>Pending → PROGRESSING<br>Lost → ERROR |
| Job | complete → OK<br>failed → ERROR<br>otherwise PROGRESSING |
| HPA (first match) | `ScalingActive` reason `ScalingDisabled` → UNSPECIFIED, "Disabled"<br>`AbleToScale` or `ScalingActive` False → ERROR, its reason<br>`ScalingLimited` with `TooManyReplicas` → WARNING, "At max" (at its maximum without wanting more is OK)<br>desired ≠ current → PROGRESSING, "Scaling up" / "Scaling down"<br>no conditions and no replicas → PROGRESSING, "Pending"<br>otherwise OK |
| **Generic** | `status.conditions[type=Ready]` (or `Available`, or a Gateway's `Programmed`): True → OK, False → ERROR<br>a policy (`status.ancestors`): §6.4, link Relations<br>no conditions → UNSPECIFIED |

`PodDetail.volumes` lists the mounted ConfigMaps, Secrets and PVCs (projected sources included); each `VolumeRef.namespace` is the pod's namespace.

`fields` holds the Kind's Column keys:
- Known kinds have typed columns, for example Pod: `ready, status, restarts, node, ip, age`.
- HPA: `target, metrics, replicas, min, max, status, age`. `metrics` is `name current/target` for each metric of the spec, in its terms (percentage, average per pod or total), with `?` for a value the controller doesn't have; the table shows the values, and the names in the tooltip (`metricValues`). `replicas` is `4 → 6` while the HPA wants another count; it sorts and filters on the current one.
- Custom resources get columns from `additionalPrinterColumns`, evaluated with JSONPath. They always also get `age`.

### 6.4 Relations

| Name | Meaning |
|---|---|
| `owner` | ownerReferences, one level up |
| `owned` | objects whose ownerReferences contain the uid (`owner-uid` index), in every running informer plus the `owned` candidates below |
| `events` | events whose involved object has the uid |
| `pods` | workloads: pods whose owner chain reaches the object (Deployment → RS → Pod, CronJob → Job → Pod)<br>Service: pods in the same namespace matching the selector<br>Node: `node-name` index<br>ConfigMap, Secret, PVC: `volume:` index |
| `node` | a Pod's node |
| `services` | services whose selector matches a Pod |
| `configmaps`, `secrets`, `pvcs` | used by a Pod, or by a workload's pod template: mounted, read by a container's environment (`envFrom`, `env.valueFrom`), or an `imagePullSecrets` entry (§ indexes above) |
| `pv` | a PVC's `spec.volumeName` |
| `target` | the workload an HPA scales (`spec.scaleTargetRef`), of any kind |
| `policies` | HTTPRoute, GRPCRoute, TLSRoute: the policies that affect the route (link Relations below) |
| `backends` | the same routes: the objects of `rules[].backendRefs` and of `RequestMirror` filters |
| `gateways` | the same routes: the objects of `parentRefs`, and the Gateway of a ListenerSet among them; a ListenerSet: its Gateway |

A Relation Watch (`RelatedSelector`) re-evaluates its result set when the `from` object or any candidate changes. It sends ADDED and DELETED events as members join or leave the set.

**`owned` beyond the watched kinds** (`relations_owned.go`). Each evaluation from an object O of kind K, group G also leases metadata-only informers (§6.2) for up to **20 candidate kinds**:
1. kinds the owner-kind map has seen owned by K (any group);
2. if G is a custom group (contains a dot and doesn't end in `.k8s.io`, e.g. `cert-manager.io`, `cluster.x-k8s.io`): every kind of G.

Skipped: kinds with a full informer (searched directly), core kinds, events, kinds without list+watch, cluster-scoped kinds when O is namespaced, and denied kinds. Candidates are best-effort: their errors never become the Watch's STATUS. The Watch sends ADDED for the members already known as soon as its own informers synced, more ADDED as candidates sync, and SYNCED once every candidate synced or failed. A member found by both a metadata and a full informer uses the full Summary; the switch is sent as MODIFIED.

**Link Relations** (`links.go`) are objects linked by names in specs. `links_table.go` declares them per kind, and it is the only file to edit to give another kind linked objects:
- `refs`: a function that reads the references of a spec (`backends`, `gateways`, `target`, and also `node`, `pv`, `configmaps`, `secrets`, `pvcs`). An object that has the same Relation is followed too.
- `policies`: a list of (targets, policy kinds). The targets are the object itself or one of its `refs` Relations. For a route: SecurityPolicy, BackendTrafficPolicy and EnvoyExtensionPolicy on the route; the same plus ClientTrafficPolicy on its Gateways; BackendTLSPolicy and BackendTrafficPolicy on its backends. Another controller's policies are more kinds in these lists.

Rules:
- *Attachment* (`attachment.go`, no kind in it): `spec.targetRefs`, the older `spec.targetRef`, and `spec.targetSelectors` (labels). A policy is looked for in its target's namespace only: a `targetSelectors[].namespaces` that reaches other namespaces is not followed. A policy on a listener the route doesn't use (`parentRefs[].sectionName`) is left out.
- *Via*: why a policy is there, in the `via` field of the Summaries this Watch sends (copies: the cached ones are shared). `RelationInfo.columns` declares it, and the Frontend shows these columns with the kind's own. A policy with several targets is one row with several reasons.
- *Status*: from the policy's `status.ancestors[].conditions`, the worst one (`Accepted=False` or `ResolvedRefs=False` → its reason; `Overridden`, `Warning`; `Accepted`). KETUI doesn't work out which policy wins.
- *Loading*: only while a Pane shows them, one informer per kind and namespace concerned, or the kind's own when it already runs. Core kinds (Services) use theirs.
- *Missing data*: all of it is best-effort. A policy kind the cluster doesn't have is skipped. A kind that can't be listed, or a named object that doesn't exist (unless the reference is `optional`), is a line in `StreamStatus.notices`, which the Pane shows above its rows; the status stays OK.

The graph follows the ones listed in §6.5, not those of routes and HPAs. Its first message waits until the objects they name are loaded, or can't be.

**`owner` through unwatched kinds**: the owner's kind (resolved from the ownerReference) gets a lazy full informer. If its list is denied, the owner is fetched with one GET instead, cached for 1 minute.

### 6.5 Graph
- Breadth-first search from the root, to `depth` (default 2), through the relations `owner, owned, pods, services, node, configmaps, secrets, pvcs, pv`. Events are not included.
- A node outside `namespaces` is still included, with `out_of_scope=true`.
- Capped at 300 nodes.
- `owned` expands through the metadata-only candidates of §6.4 too. The first graph is sent once the graph's own informers synced; nodes found through candidates arrive in later graphs as the candidates sync (the fingerprint also covers status, field count and detail, so a metadata Summary upgraded to a full one is resent).
- **Redundant edges are pruned** after the search (`graph_prune.go`, mirrored in the mock). Traversal is unchanged, so pods are still reached directly and their Nodes and Services stay within depth 2.
  - A `pods` edge A–P is dropped when P's direct owner is in the graph, is not A, and is owned by A. Example: Deployment–Pod is dropped when Deployment–ReplicaSet–Pod is drawn.
  - A `configmaps`, `secrets` or `pvcs` edge from a non-Pod A to V is dropped when a Pod owned by A also links to V.
- The Frontend grows the dock to at least 62% of the Tab height when a Graph Pane opens.

### 6.6 Problems
`Manager.WatchProblems` (`problems.go`, → `ResourceService.WatchProblems`, the Problems view, user-specs §15) evaluates rules over the **warm cache only** (the raw objects of the core informers and the events Summaries). It warms the Context like a Watch (one `acquire`), leases the events informers of `eventKeys(namespaces)` (per namespace on large clusters), and waits until the rule informers synced (or failed) before the first send.

- **Stream**: the full ranked list at once; then, on any change of a rule kind or of events, again after a debounce of ≥500ms, and every 15s (time thresholds, event window). It is sent only when it changed (`proto.Equal`). Times come from the injectable clock.
- **Scope**: namespaced objects in `namespaces` (empty = all); Nodes always; events whose namespace is in scope or whose involved object is cluster-scoped.
- **Rank**: severity (ERROR first), then `since` most recent first, then kind, namespace, name, reason.
- **One row per resource**: the first matching rule wins (errors before warnings, in the order below).

| Kind | ERROR | WARNING |
|---|---|---|
| Pod (skipped when terminating or Succeeded) | phase Failed (reason = `status.reason`, e.g. Evicted)<br>a (init) container waiting with CrashLoopBackOff, ImagePullBackOff, ErrImagePull, ErrImageNeverPull, InvalidImageName, CreateContainerConfigError, CreateContainerError, RunContainerError<br>OOMKilled: current state, or last state finished ≤ 60 min ago | Pending and created > 5 min ago (reason `Unschedulable` from `PodScheduled=False`, else `Pending`)<br>`Restarting`: a container's last termination finished ≤ 15 min ago<br>`NotReady`: Running with `Ready≠True` for > 2 min (condition transition time) |
| Deployment, StatefulSet, DaemonSet (desired: `spec.replicas` default 1; DaemonSet `desiredNumberScheduled`) | `Unavailable`: 0 ready with desired > 0 | `ProgressDeadlineExceeded` (Deployment `Progressing` condition)<br>`Degraded`: ready < desired for > 5 min |
| Job | `Failed=True` (reason from the condition, e.g. BackoffLimitExceeded) | |
| PersistentVolumeClaim | phase Lost | phase Pending, created > 2 min ago |
| Node | `Ready≠True` → `NotReady` | MemoryPressure, DiskPressure, PIDPressure, NetworkUnavailable; `Unschedulable` (cordoned; since the taint's `timeAdded`) |
| Event | | type Warning, last seen ≤ 60 min ago, grouped per (involved object uid, reason): count summed, message and `since` of the latest |

- **Since**: from the object (condition transition, termination time, creation, taint time). Workloads have no reliable timestamp for "short of replicas", so the Manager remembers when it first saw each workload degraded (per Context, any stream; seeded by `Available=False`'s transition time; dropped when it recovers or after 2h unseen).
- **Collapse**: an event group whose involved object (by uid, else kind/namespace/name) has a resource row is merged into that row: the row's `count` becomes the events' summed count, and the latest event message replaces the row's message when that one is weak (empty or synthetic, or the generic image pull back-off) and the event reason isn't generic (`BackOff`). Other event groups become WARNING rows whose Summary is the involved object's cached Summary, or a minimal one (ref only) when it isn't cached.
- `count` is 1 for resource rows without events.

The mock (`web/src/api/mock/problems.ts`) applies the same rules to the fake cluster; it remembers restart and not-ready times since the mock objects have no timestamps for them.

## 7. Ops (`internal/server`)

- **Protection** comes from `internal/config` and is checked in a handler middleware before any mutation or exec:
  - Every request that has a `confirm_name` is one, unary or streaming (Drain, RunCommand): the interceptor checks it before the handler sees it. `TestEveryMutationIsGuarded` fails for a new call that is neither guarded nor listed as harmless. Exec, a plain WebSocket, calls the same `checkProtection`.
  - read-only → `PermissionDenied "context is read-only"`
  - Protected and `confirm_name != ref.name` → `FailedPrecondition "confirmation required"`
  - `CheckExec`, `CheckPortForward`, `StopPortForward` and `Search` have no `confirm_name`: they aren't subject to it. `RunCommand` is only checked for mutating commands (§7.2).
- **CheckExec** (exec pre-flight, §4.3), read-only, answers `{allowed, reason, needs_confirmation, containers}`:
  - read-only Context → `allowed=false, reason "context is read-only"`
  - `needs_confirmation` = the Context is Protected
  - GET the pod: missing → `allowed=false` (`pod "x" not found`); terminating, or phase not `Running` → `allowed=false`
  - `container` (empty = default container, honouring `kubectl.kubernetes.io/default-container`) must exist and, if it has a status, be running
  - RBAC: a `SelfSubjectAccessReview` for `create pods/exec` on the pod in its namespace; denied → `allowed=false` with the reason
  - `containers` lists the pod's (non-init) containers whenever the pod was found
- **Search**: `Manager.Search` (§6.2.1); `context` is required.
- **Apply**: decode the YAML, check that the name and kind match `ref`, then set `metadata.resourceVersion = req.resource_version` and send an Update through the dynamic client. A 409 Conflict → GET the current object and return `conflict=true` with `current_yaml`.
- **Delete**: foreground propagation.
- **Scale**: through the scale subresource.
- **Restart**: patch `spec.template.metadata.annotations["kubectl.kubernetes.io/restartedAt"]` with the current time (RFC3339).
- **RolloutHistory / Rollback** (`internal/server/rollout.go`), as `kubectl rollout history` / `undo`:
  - A Deployment's revisions are the ReplicaSets it controls (`deployment.kubernetes.io/revision`). The current one carries the Deployment's revision. A rollback JSON-patches `spec.template` with the ReplicaSet's template, without its `pod-template-hash` label. It is skipped when the template already matches, and refused while the Deployment is paused.
  - A StatefulSet's or DaemonSet's revisions are the ControllerRevisions it controls. The current one is the StatefulSet's `status.updateRevision`, or the newest one for a DaemonSet. A rollback applies the revision's data as a strategic merge patch.
  - Revision 0 means the newest one before the current. `Rollback` carries `confirm_name`, so the protection middleware above applies.
- **Describe**: `k8s.io/kubectl/pkg/describe`, falling back to YAML plus related events for kinds it doesn't support.
- **Logs**: `tail_lines` (default 500) and `since_seconds` map to `PodLogOptions.TailLines` / `SinceSeconds`. After a restart, a followed container resumes from `SinceTime` without them. One `GetLogs` stream per (pod, container). Lines are batched for up to 50ms or 500 lines. A workload `ref` fans out to its pods through `Manager` (relation `pods`). Container `"*"` means every container.
  - Bulk logs: `ref` plus `refs` (each a pod or a workload, same Context as `ref`; another Context → `InvalidArgument`) are resolved in order into one de-duplicated pod list, each workload expanding to its pods. Lines keep `pod` as the prefix.
  - Following (`follow` and not `previous`), the `pods` watch of each workload ref stays open after its snapshot: an added pod joins the stream (it waits for its containers to run), a deleted one has its streams stopped. When a container's log stream ends, the Backend polls the pod (1s, doubling to 10s) until the container runs again, then resumes with `sinceTime` = when the last stream ended (no repeated tail); a newer `startedAt` than the one read when the stream opened, or last seen, means a restart. A stream that ended in under 1s waits 1s before retrying. The call ends when every followed container has ended and no workload is watched (e.g. a single deleted pod), and only after all its goroutines stop. A workload with no pods yet streams nothing instead of `NotFound`.
  - `LogChunk.info` carries those changes as notices (`new pod X: following it`, `X/c restarted`, `pod X deleted`, `no pods yet: waiting for new ones`); `LogChunk.error` stays for failures. The Frontend shows both inline, `info` in the accent colour.
- **Live YAML / describe**: the Frontend watches the resource through the `Watch` of its kind in its namespace (shared with a Pane showing that kind there) and refetches `GetObject` / `Describe` 500ms after the `resourceVersion` moves past the loaded one. The YAML is replaced in the Monaco model with its view state saved and restored. A resource that leaves the watch after being seen is shown as deleted, with no further refetches.
  - With a single ref its error is returned as before. With several, a ref that fails (not found, forbidden) becomes a `LogChunk.error` and the rest still stream; only when no pod is left does the call fail (`NotFound`).
- **Metrics**: polls the `metrics.k8s.io` API every 15s for the namespaces in scope. If the API isn't there, the stream ends with `Unavailable` straight away.
- **Port-forward**: §7.1.
- **GetObject**:
  - strips `metadata.managedFields`
  - Secrets are returned as stored, with the data still base64-encoded
  - asks the cluster for the object only, so the YAML shows after one request
- **GetSchema**: the schema of a kind, asked for by the edit pane, and by the YAML pane once its field docs are open:
  - `json_schema` is built from the kind's OpenAPI v3 schema (`/openapi/v3`), converted to JSON Schema and cached per GVK; it is empty if that fails, and asked for again the next time

**Pod state** (`podstate.go`): whether a pod can be used, whether it is still the same one, and when a container last started are read in one place, for logs, exec, debug and port-forward. Each keeps its own way to wait: logs polls for as long as the pod exists, debug gives up on image errors and after a timeout, port-forward watches.

### 7.1 Port-forward (`PortForwardService`, `proto/ketui/v1/portforward.proto`, `internal/server/portforward*.go`)

The Backend owns the sessions (user-specs §17): they outlive Frontend connections and end with the Backend.

- **Targets** (`ref`): a Pod, a Service, or a Deployment / StatefulSet / DaemonSet / ReplicaSet; any other kind → `InvalidArgument`. The remote port is `remote_port` (a number), or `remote_port_name` when the number is 0. For a Service it names a **service port**; otherwise a **container port** (a number needn't be declared; a name must be).
- **Resolution** (`pfResolve`, live reads, not the cache):
  - Pod: GET it; missing → `NotFound`; terminating or not `Running` → `FailedPrecondition`.
  - Service: GET it; find the service port (number or name); not TCP → `InvalidArgument`; no selector → `FailedPrecondition`. LIST the pods matching the selector; take the **ready** ones (Running, not terminating, `Ready=True`) by name; the first whose target port resolves wins. `targetPort`: a number (0 = the service port), or a name looked up in the pod's container ports (TCP). None → `FailedPrecondition "no ready pod for service …"`.
  - Workload: its pods through the Manager's `pods` Relation (a related Watch until SYNCED, like bulk logs), each one GET live; the first ready one by name where the port resolves.
- **Pre-flight** `CheckPortForward{ref}` (read-only, not subject to `confirm_name`) → `{allowed, reason, needs_confirmation, ports, pod}`: read-only Context → `allowed=false, "context is read-only"`; `needs_confirmation` = Protected; `ports` = the pod's or the workload template's container ports (with their container), or the Service's ports with `target_port` (a named one resolved against the resolved pod) and `target_port_name`; `pod` = what the first TCP port resolves to now (failure → `allowed=false` with the reason); then RBAC.
- **RBAC**: a `SelfSubjectAccessReview` for `create pods/portforward` on the resolved pod in its namespace, in the pre-flight and in Start; denied → `allowed=false` / `PermissionDenied` with `not allowed to port-forward to pods in namespace "x" (RBAC: create pods/portforward)` plus the reason.
- **Start** `StartPortForward{ref, remote_port | remote_port_name, local_port, confirm_name}`: protection by the interceptor (read-only → `PermissionDenied`, Protected → `confirm_name` = the target's name); resolve; RBAC; listen on `127.0.0.1:<local_port>` (0 = a free port; in use → `FailedPrecondition "local port N is already in use"`; below 1024 without privileges → `FailedPrecondition`); dial the first tunnel (failure → `Unavailable`, nothing kept). Returns the `PortForward` in state ACTIVE. Ids are random (`pf-<12 hex>`).
- **Tunnel**: `PFDialer` (injectable, `Options.PortForwardDialer`) → `PFTunnel{Forward(conn, port), Done(), Close()}`. The real one dials the pod's `portforward` subresource with `transport/spdy` (protocol `portforward.k8s.io`) and the Context's `rest.Config`; each local connection gets an error stream and a data stream with one request id, like client-go's `PortForwarder` (whose listener handling we don't use: the session owns its listener so the local port survives reconnects). An error on one connection's error stream (e.g. nothing listens on the port) becomes `PortForward.error` while the session stays ACTIVE; the next successful connection clears it.
- **Supervision**: each session watches its pod (a Watch on `metadata.name`, re-checked by GET when the watch drops, uid compared so a same-named replacement counts as gone). The pod deleted, terminating, replaced or no longer Running, or the tunnel's `Done()`, means the connection is lost:
  - Pod target → FAILED with the reason; the listener is closed; the session stays in the list until stopped.
  - Service / workload target → RECONNECTING with the reason; re-resolve and re-dial after a backoff of 500ms doubling to 10s (`Options.PortForwardBackoff` sets the first delay), keeping the listener; each failed attempt's reason is shown. Local connections accepted meanwhile wait up to 10s for the new tunnel, else they are closed.
- **Stop** `StopPortForward{id}` closes the listener and the tunnel and removes the session (any state; unknown id → `NotFound`). It changes nothing in the cluster, so it needs no confirmation, even in read-only Contexts.
- **Watch** `WatchPortForwards{context}` (empty = every Context): the full list (oldest first) at once, then on every state change, and traffic counters (`connections`, `bytes_in`, `bytes_out`) at most once a second; a list equal to the last one sent is not sent.
- `PortForward`: `id, target` (as asked, uid cleared), `pod, remote_port` (on the pod), `service_port` (Service target), `port_name, local_port, address` (`127.0.0.1:N`), `url` (`http://127.0.0.1:N`), `state` (STARTING / ACTIVE / RECONNECTING / FAILED / STOPPED), `error, started, connections, bytes_in, bytes_out`.

### 7.2 Custom commands (`CommandService`, `proto/ketui/v1/commands.proto`, `internal/config/commands.go`, `internal/server/commands.go`)

Local programs run by the Backend on one resource (user-specs US-7.8, ADR 0004).

- **Definitions** live only on disk. They are the built-in presets (`config.BuiltinCommands`), merged with `commands.yaml`:
  ```yaml
  commands:
    - id: flux-reconcile          # a built-in id without `command`: patches the preset
      key: R                      #   (label, description, key, confirm, mutating, output, timeout, enabled)
    - id: flux-suspend
      enabled: false              # removes a command (built-in or not)
    - id: kubectl-events          # [a-z0-9][a-z0-9._-]*, unique
      label: Events
      description: kubectl events for this resource
      key: v                      # one character: its key in the run menu (optional)
      kinds: ["*"]                # Kind or Kind.group (case-insensitive); "*" = every kind; required
      command: kubectl            # program: looked up in the Backend's PATH, or an absolute path
      args: [events, --for, "{{.Kind}}/{{.Name}}", -n, "{{.Namespace}}", --context, "{{.Context}}"]
      env: { KUBECTL_EXTRA: "{{.Group}}" }  # extra environment (templates too)
      mutating: false             # default true: read-only / Protected rules apply
      confirm: false              # default false: ask before running
      output: dock                # dock (default) | toast
      timeout: 1m                 # 1s…1h, default 5m
  ```
  - An entry with `command` and a built-in id replaces that preset (it is then no longer `builtin`).
  - Validation: unknown fields, a bad id, a duplicate id, a missing command or kinds, a bad key, output or timeout, and a template that fails on sample values (an unknown variable or bad syntax) all make the file invalid. So do two user commands with the same key on a common kind (`*` overlaps every kind). When a user command and a built-in one share a key on a common kind, the built-in one loses its key: it stays in the menu, runnable with `↵`.
  - An invalid file keeps the last valid set and reports the error in `WatchCommandsResponse.error`, like layouts.yaml.
- **Templates**: Go `text/template` with `missingkey=error`, each argument and env value rendered on its own. The variables are:
  - `Name`, `Namespace`, `Context`, `Kind`, `Group`;
  - `Version` and `Resource`, from `Manager.ResolveKind`, best effort (empty `Resource` if discovery fails);
  - `Kubeconfig`, the `--kubeconfig` file, absolute, or else the temporary one-Context file below (empty if it couldn't be written);
  - `APIVersion`, as in manifests: `apps/v1`, or `v1` for core kinds;
  - `FluxKind`, the last word of the flux CLI noun: `kustomization`, `helmrelease`, `git`, `helm`, `oci`, `bucket`, `chart`, `repository` or `update`, and empty for other kinds.

  An argument that renders to an empty string is left out, so `"{{if .Namespace}}--namespace={{.Namespace}}{{end}}"` disappears for cluster-scoped kinds. A literal `""` still passes an empty argument.
- **Built-in presets**:
  - `flux-{reconcile,suspend,resume}`: `flux <verb> {{.FluxKind}} {{.Name}} -n {{.Namespace}} --context {{.Context}}`, plus `--with-source` for reconcile. They apply to Kustomization and HelmRelease.
  - `-source` variants: `flux <verb> source {{.FluxKind}} …`, for GitRepository, HelmRepository, OCIRepository, Bucket and HelmChart.
  - `-image` variants: `flux <verb> image {{.FluxKind}} …`, for ImageRepository and ImageUpdateAutomation.
  - Keys `r` / `s` / `u`; all are mutating, with output in the dock.
  - Read-only (`mutating: false`):
    - `flux-tree`: `flux tree kustomization …`, on Kustomizations, key `t`;
    - `flux-events`: `flux events --for {{.Kind}}/{{.Name}} …`, on every Flux kind, key `e`;
    - `flux-logs`: `flux logs --kind … --name …`, on every Flux kind, key `l`;
    - `flux-trace`: `flux trace {{.Name}} --kind … --api-version {{.APIVersion}} [--namespace=…]`, on every kind (`*`), key `m`.
  - On HelmReleases, both mutating: `flux-reconcile-force` (`--force`, key `f`) and `flux-reconcile-reset` (`--reset`, flux 2.3+, key `x`).
- **WatchCommands** sends the list, then sends it again on every change of commands.yaml (`config.TopicCommands`). Each `Command` carries:
  - `available` and `unavailable_reason`, from `exec.LookPath` (injectable through `Options.LookPath`);
  - `builtin`;
  - `kinds` as KindRefs (empty = every kind);
  - `path`, the absolute path of commands.yaml.
- **RunCommand** `{ref, command_id, confirm_name}` checks, in order:
  - `ref` needs a context, a kind and a name (else `InvalidArgument`);
  - the command id must exist (else `InvalidArgument`);
  - the command must apply to the kind (else `InvalidArgument`);
  - no value of `ref` (name, namespace, Context, kind, group, version) may start with `-` (else `InvalidArgument`): the program would read it as an option. Kubernetes allows such names for RBAC objects;
  - a mutating command goes through the interceptor's check (§7): read-only → `PermissionDenied`, Protected → `confirm_name` must be the name, else `FailedPrecondition`;
  - the program must be found (else `FailedPrecondition`);
  - the templates must render (else `InvalidArgument`).

  It then streams `started{argv}`, then `output{text, stderr}` chunks, then one `exit{code, error, duration_ms}`.
  - Process:
    - `exec.CommandContext` with the resolved path, no shell, and stdin `/dev/null`;
    - the working directory is the home directory;
    - the environment is the Backend's own, plus `KUBECONFIG`, plus the rendered `env`. `KUBECONFIG` is the `--kubeconfig` file when one was given; otherwise a temporary 0600 file holding only the Context (`Manager.ContextKubeconfig`, as merged in §6.1), removed when the run ends, so the program sees the same cluster and credentials as KETUI;
    - the process runs in its own process group.
  - Output: stdout and stderr are copied as they come, in chunks of at most 8 KiB, without splitting a UTF-8 sequence; invalid bytes become U+FFFD. At most 4 MiB is streamed per run, then a `… output truncated` notice; the program keeps running and its further output is drained.
  - Ending:
    - On the timeout, or when the call is cancelled (the client closed the stream), the process group gets SIGTERM, and the process gets SIGKILL 5s later (`WaitDelay`). `exit.error` is then `timed out after …` or `cancelled`.
    - `code` is the exit code, or -1 when the program was killed or didn't start.
  - Every run is logged: command id, Context, namespace, name, argv, pid, exit code and duration.
  - Running commands don't count for idle shutdown by themselves: their stream is an open client stream (§3), and closing the browser cancels them.

### 7.3 Node maintenance (`NodeService`, `proto/ketui/v1/nodes.proto`, `internal/server/nodes.go`)

Done with `k8s.io/kubectl/pkg/drain` (kubectl's own code) on the Context's typed client. No binary is involved.

- `ref` must be a core `Node` (else `InvalidArgument`); a missing Node → `NotFound`.
- **Cordon** `{ref, unschedulable, confirm_name}`: `drain.CordonHelper` (a strategic merge patch of `spec.unschedulable`, falling back to an update). It returns `changed=false` when the Node already was in that state. Protection comes from the middleware.
- **Drain** `{ref, confirm_name, delete_emptydir_data, force, grace_period_seconds, timeout_seconds}` → `stream RunCommandEvent`, the same events as `RunCommand`, so the Frontend shows it like a command:
  - `started.argv` is the equivalent kubectl line: `drain <node> --ignore-daemonsets [--delete-emptydir-data] [--force] [--grace-period=N] --timeout=… --context=…`.
  - The sequence is `drain.RunNodeDrain` with readable progress:
    1. Cordon (`node/x cordoned`, or `already cordoned`).
    2. `GetPodsForDeletion` with `IgnoreAllDaemonSets`. Its errors fail the drain before any eviction, with exit 1 and `cannot drain: …`, and the Node stays cordoned. Its warnings go to stderr.
    3. `DeleteOrEvictPods`: Eviction API when the server supports it, else delete. 429s (PDB) are retried every 5s until the timeout. It then waits until each pod is gone and prints `pod/x evicted`.
    4. `node/x drained`, exit 0.
  - Options:
    - grace period ≤ 0 means each pod's own;
    - the timeout is 5 min by default, at most 1 h;
    - cancelling the call cancels the helper's context, so evictions already sent stay and the Node stays cordoned.
  - The helper's writers are called from several goroutines; a mutex-protected writer feeds one channel that the handler sends from.
- The Frontend (`features/nodes`, `features/actions`):
  - Action `cordon` (`u`): from the Summary's `NodeDetail.unschedulable`, `u` cordons or uncordons. There is no dialog except `askConfirmName` in a Protected Context; the toast's Undo reuses the confirm name.
  - Action `drain` (`Shift+D`) opens the `drain` dialog.
  - In bulk, `cordon` / `uncordon` are `BulkMutation`s in the bulk dialog, and `drain` runs `executeDrain` with `limiter(1)` (one Node at a time).
  - Drains use `startStreamRun` (`store/commands.ts`) and the `command` dock pane with `commandId: 'native:drain'`; that pane's `r` reopens the dialog.
- The mock (`web/src/api/mock/nodes.ts`) flips `unschedulable` (its scheduler already skips such Nodes). A mock drain cordons, refuses pods without an owner unless `force`, skips DaemonSet pods, and deletes the rest at once, so their controllers recreate them on other Nodes.

### 7.4 CronJobs (`CronJobService`, `proto/ketui/v1/cronjobs.proto`, `internal/server/cronjobs.go`)

- `ref` must be a `batch` `CronJob` with a namespace (else `InvalidArgument`); a missing one → `NotFound`. Protection comes from the middleware: both requests carry `ref` and `confirm_name`.
- **Trigger** `{ref, confirm_name}` → `{job}`: what `kubectl create job --from=cronjob/<name>` does, on the typed client.
  - The Job is named `<cronjob>-manual-<5 random chars>`, with the CronJob's name cut so the whole fits in 63 characters (it becomes a label value).
  - Labels and annotations come from `jobTemplate.metadata`, plus `cronjob.kubernetes.io/instantiate: manual`. The spec is `jobTemplate.spec`, and the CronJob is the controller owner, so the Job shows in its Linked Panes.
  - `spec.suspend` is ignored: a suspended CronJob can still be run by hand.
- **Suspend** `{ref, suspend, confirm_name}` → `{changed}`: a merge patch of `spec.suspend`. It returns `changed=false` when the value is already set.
- The Frontend (`features/actions`):
  - Action `trigger` (`t`): `askConfirmName` with verb `run`, then a toast with a **Logs** button that opens a `logs` dock pane on the Job (all pods, following new ones, US-8.6).
  - Action `suspend` (`u`): from the Summary's `fields.suspend`, `u` suspends or resumes; the toast's Undo reuses the confirm name.
- The mock (`web/src/api/mock/cronjobs.ts`) creates the Job and one pod that runs for 4 s, then completes; suspend flips `spec.suspend`.

The mock (`web/src/api/mock/commands.ts`) lists the Flux presets plus two example user commands (`kubectl-events`, and `stern`, which is unavailable). On the mock Flux Kustomizations (namespace `flux-system`) it prints what `flux` would and really suspends and resumes them.

The mock (`web/src/api/mock/portforward.ts`) keeps the same rules and states; its pods declare no ports, so it derives them from the Services selecting them (else `http 8080`), and it adds fake traffic. Nothing listens locally in the mock.

### 7.5 Debug containers (`DebugService`, `proto/ketui/v1/debug.proto`, `internal/server/debug.go`)

- **Debug** `{ref, image, target_container, namespace, privileged, confirm_name}` → `{namespace, pod, container, throwaway}`. `ref` is a core `Pod` (with a namespace) or `Node`, else `InvalidArgument`; protection comes from the middleware. The image defaults to `busybox:1.37`.
- **Pod**: refused (`FailedPrecondition`) unless the pod is Running and not terminating; `target_container` must be one of its regular containers. It appends an ephemeral container `debugger-<5 random chars>` (unique in the pod) with `stdin`, `tty`, `imagePullPolicy: IfNotPresent` and `targetContainerName`, through the `ephemeralcontainers` subresource (`UpdateEphemeralContainers`). A `NotFound` from the subresource while the pod exists means the cluster has no ephemeral containers (< 1.25): `FailedPrecondition` with that message.
- **Node**: the Node must exist. It creates, in `namespace` (default `default`), the pod `node-debugger-<node>-<5 chars>` (the Node name cut to fit 63 characters), as `kubectl debug node/…` does: `nodeName`, `hostPID`, `hostNetwork`, `hostIPC`, `restartPolicy: Never`, a toleration `operator: Exists`, a `hostPath /` volume mounted at `/host`, one container `debugger` with `stdin`, `stdinOnce`, `tty`, and `privileged: true` when asked (kubectl's `sysadmin` profile). Labels `ketui.dev/debug=throwaway` and `app.kubernetes.io/managed-by=ketui`. The response has `throwaway=true`.
- **Waiting**: the Backend polls the pod every 500 ms, up to 2 minutes, until the debug container runs. A waiting reason that won't fix itself (`ErrImagePull`, `ImagePullBackOff`, `InvalidImageName`, `ErrImageNeverPull`, `CreateContainer(Config)Error`, `RunContainerError`), a terminated container, or an ended pod fails with `FailedPrecondition` and the reason. The timeout gives `DeadlineExceeded` with the last waiting reason (e.g. the `PodScheduled` condition's message). A Node debug pod that fails, times out or is cancelled is deleted (grace period 0). If the Backend itself dies during a session, the pod stays behind; its label makes it easy to find (`/ ketui.dev/debug=throwaway` in the Pods Pane).
- The Frontend (`features/debug`): action `debug` (`b`, pods and nodes, mutating) opens the `debug` dialog: image (free text plus presets, the last one kept in `localStorage` `ketui.debugImage`), the target container (Pod), the namespace and the privileged toggle (Node), and the type-the-name confirmation. `startDebug` shows a loading toast, calls `Debug`, then opens a `debug` dock pane on the returned pod and container with `opts = {container, debug: {image, of, throwaway}, confirm}`. `TerminalPane` then skips `CheckExec`, connects with `attach=1`, prints kubectl's "If you don't see a command prompt, try pressing Enter.", and disables Reconnect for a throwaway pod (it is gone). The attach's `confirm` is the returned pod's name when a name was typed.
- The mock (`web/src/api/mock/debug.ts`) checks the target the same way and answers after 600 ms; images starting with `bad/` fail with `ErrImagePull`. The mock shell (`mockExec.ts`) serves the attach session.

### 7.6 Served URLs (`URLService`, `proto/ketui/v1/urls.proto`, `internal/server/urls.go`)

`ListURLs(ref)` lists the URLs an Ingress or an HTTPRoute serves (rules: user-specs US-7.13). It is asked when `o` is pressed, not kept in the Summary: an HTTPRoute's URLs depend on its parent Gateways, and a Summary is built from one object (it would not change when a Gateway does).

- Read-only: one GET of the resource, plus one per parent Gateway, in the HTTPRoute's API version. A Gateway that can't be read is skipped; when none can, `reason` says so.
- No gateway-api Go dependency: the few fields used are decoded from the unstructured object.
- The Frontend opens one URL right away, or the URL picker for several, through `lib/openUrl.ts` (`window.open`; the desktop shell hands external links to the system browser).

### 7.7 Diagnostics (`DiagnosticsService`, `proto/ketui/v1/diagnostics.proto`, `internal/diag`, `internal/server/diagnostics.go`)

What the Backend is doing (user-specs §20). Read-only, kept in memory only.

- **Tasks** (`diag.Tasks`): `Begin` … `End(err)` around the work. `daemon.Serve` makes one and gives it to the engine (`kube.Options.Tasks`) and the server (`server.Options.Tasks`). A nil one records nothing. A task has facts only (`diag.Work`: kind, resource or request, namespace, priority); the Frontend words them (`taskTitle`).

  | Kind | From | To |
  |---|---|---|
  | `LOAD` | an informer starts (`cache.go`) | its first list is in the cache, it stops, or the cluster refuses the kind (forbidden, not found). Any other error is shown while it tries again |
  | `DISCOVERY` | discovery starts (`kinds.go`) | every API group answered |
  | `REQUEST` | a request is sent (`trackedTransport`, under both the scheduler's clients and discovery's) | its answer is read. A watch, a followed log and an exec end once their answer starts: they last by design |
  | `QUEUED` | the scheduler doesn't let a request go at once (§6.1) | it is sent, or given up |

  - All that the engine records is in `internal/kube/tasks.go`. The scheduler doesn't know about tasks: it calls `onWait`.
  - The last 100 finished tasks are kept, except `QUEUED` ones and requests that succeeded in under a second.
  - A request shows its method and path, never its query, which can hold an exec's command.
  - The time a kubeconfig credential plugin takes (`aws eks get-token`…) comes before the request: only the load or the discovery that waits for it is shown.
- **Logs** (`diag.Logs`): a `slog.Handler` that keeps the last 2000 records, then passes them to the one writing `backend.log`. `ketui serve` sets it up, and sends client-go's own logs (klog) through it too.
- `WatchTasks` sends both lists at once, then when they change, at most every 250ms. `WatchLogs` sends the kept entries at once (possibly none), then the new ones.

## 8. Frontend (`web/`)

### 8.1 Stack
- React 19 and Vite, TypeScript in strict mode
- Tailwind v4 and shadcn/ui (Radix)
- TanStack Table and TanStack Virtual
- @xyflow/react with elkjs (layered layout)
- @xterm/xterm with the fit addon
- @monaco-editor/react with monaco-yaml
- Zustand
- cmdk for the Command Bar
- @connectrpc/connect-web (`createConnectTransport({baseUrl: location.origin})`; cookie auth comes along automatically, same-origin)

### 8.2 Structure
```
web/src/
  gen/                 generated
  api/                 transport, clients, mock transport (fake cluster data generator)
  store/               zustand: tabs, contexts, per-Pane resource stores fed by Watch streams
  keys/                keyboard system: scoped keymaps (global, tab, pane, overlay), help registry
  components/ui/       shadcn components
  features/
    tabs/ panes/ table/ graph/ logs/ terminal/ editor/ command-bar/ dialogs/ statusbar/ help/ problems/ portforward/
  app/                 App shell, theme
```

### 8.3 Data flow
- **Identity.** A resource reference names its own Context: `SelRef.context`, like `Summary.ref.context`.
  - `resourceKey(ref)` (`lib/k8s.ts`) is `<context>|<uid>` (`<context>|<ns>/<name>` without a uid). Feeds, table rows, the Selection, lookups and dialog keys all use it. `sameSel` compares the Context first.
  - Actions, dialogs (`DialogState` carries no Context), dock panes and Linked Panes take their Context from their target, never from the Tab.
  - `tab.context` is the Tab's *home* Context (a fleet's first member): kinds' columns, the Layout, the single-Context Problems view and badge, and the protect commands. Callers read it through the Tab scope (below), never directly.
- **Back history** (`store/pages.ts`, US-5.4, US-5.7). A **page** is `{kind, namespaces, override, filter, selected}`: the Primary Pane's kind (or Primary view), the Tab's Namespace Scope, the Primary Pane's override, its filter and selected resource. `go(tab, page)` pushes the current page (capped at 50) and shows the new one: selections, Pane filters, edit mode and focus start over, Linked Panes' overrides stay. `back(tab, n)` shows the n-th page back. `setPrimaryKind`, `drillIn`, `restore` and `setNamespaces` (a scope change, which also drops Linked Panes' overrides) all go through it. History is runtime only.
- **Feeds.** A table Pane reads a `FeedView` (`store/feed.ts`) built by `useFeeds(specs: FeedSpec[])`, where a `FeedSpec` is `{key, make, context}`.
  - One spec gives that feed.
  - Several specs (one per fleet member) give their union. Rows never collide, because items are keyed by `summaryKey`. `members` holds each Context's `{status, message, synced, count}` for the member strip.
  - `synced` means every member is synced or has settled into a failure state, so one failing member can't block the table. `mergedStatus` is the members' own status when they agree; otherwise it is `syncing` while any member loads, else `synced`.
  - Each feed is still shared through the cache (`acquireFeed`).
  - `primaryFeedSpecs(tab, kind)` (`features/panes/primaryFeeds.ts`) is the one rule that maps a Tab to its Primary Pane watches: one per `scopeOf(tab).contexts`. For a fleet it sends the kind without a version, so each Context resolves its preferred version.
  - Relation Panes build a single spec in their source's Context.
- **Dock pane kinds** (`DockOptsByKind` in `store/tabs.ts`, `DOCK_KINDS` in `features/dock/dockKinds.tsx`). Each kind (`logs`, `exec`, `debug`, `yaml`, `describe`, `edit`, `graph`, `command`) has its own options type, so `DockPane.opts` follows `type` and opening a pane with another kind's options is a type error. The registry gives each kind its icon, verb, title, loading label and component; `DOCK_MIN_SIZE` gives the dock height some kinds need. Layout tool Panes render the same components.
- **Metrics.** `useMetrics(contexts, …)` opens one shared stream per Context. Lookups use `series(context, namespace, name)`.
- **Fleet Tab** (user-specs US-3.5): `Tab.fleet?: string[]` holds the members, `context` first, at least two (`fleetOf` normalises the list).
  - **Tab scope** (`store/scope.ts`, hooks in `store/useScope.ts`): `scopeOf(tab)` answers what callers ask about a Tab's Contexts, the same way for one Context and a fleet: `contexts` (home first), `home`, `fleet`, `label` (`a +2`), `title` (`Fleet: a, b`) and `key` (`a+b`, the identity used by page history). `scopeKinds` / `useScopeKinds` and `scopeNamespaces` / `useScopeNamespaces` give every member's kinds and namespaces, so the Command Bar, the namespace picker and the status bar offer the same lists.
  - `tabActions.setContexts` turns a Tab into a fleet Tab or back, and resets it like a Context switch.
  - `useTabContexts(tab)` (`features/tabs`) derives what the tab bar, status bar and banners show:
    - the label `a +2`;
    - Protected if any member is, read-only if all are;
    - the worst connection state, and the members in it.
  - `ResourcePane` shows the Context column and the member strip when its specs span several Contexts.
  - Problems stay per Context: `ProblemsPane` renders a notice for fleet Tabs, and the badge is hidden.
- Each Pane holds `Watch` streams through its `FeedView`. Each feed's store is a `Map<summaryKey, Summary>`, plus a sorted and filtered array.
- **Rendering cost.**
  - All feeds share one `requestAnimationFrame` flush. Feeds changed in the same frame notify in the same callback, so a fleet Tab renders once per frame, however many members changed.
  - A merged `FeedView` routes `get` and `changedAt` by the key's Context prefix, in O(1).
  - Rows are recomputed through `useLiveRows` (`features/table`). Each feed change recomputes at once while that is cheap. When a recompute takes over 8 ms (around 20k rows), feed changes apply at most every 10× that cost (at least once a second). Filter, sort and column changes always apply at once.
  - An ASCII fast path for `Intl.Collator` was measured and dropped: V8's collator is already faster.
  - **Cursor moves cost O(1), not O(rows).**
    - `ResourcePane` and `ResourceTable` find the selected row through a key→index map, built once per row set. A selection by name falls back to a scan.
    - Table rows are a memoized `TableRow` with stable handlers, so a move re-renders only the two rows whose selection changed.
    - Props derived for the table (e.g. `metrics`) must keep their identity across renders. A new object rebuilds the columns and react-table's row model for every row. On a 20k-row table, that alone cost about 20 ms per arrow press.
    - Time and metrics are never column dependencies.
      - Age cells read the shared clock `useAgeClock` (`lib/clock.ts`, 5 s).
      - Metric cells read the metrics through `MetricsCtx`.
      - Each refreshes only the cells on screen.
    - `ProblemsTable` follows the same rules: a memoized `ProblemRow`, an id→index map, and the shared clock.
    - `ResourceTable.render.test.tsx` checks the rules: a cursor move re-renders two rows; a metrics update or a clock tick re-renders none.
- When the selection changes, Linked Panes cancel their stream (AbortController) and open a new `RelatedSelector` stream.
- Chaining (US-5.3): when the focused Linked Pane's `LayoutPane.drives_next` is true, its selection is the source of the Linked Panes after it; otherwise they follow the Primary Pane's selection. (Guard: a later pane whose Relation is known, from ListRelations, not to apply to the selected row's kind keeps following the Primary Pane.)
- **Command Bar data source**: kinds (ListKinds), contexts, namespaces and commands are local; resources come from `ResourceService.Search` (each of the Tab's Contexts and its Namespace Scope, `limit` 50 each), debounced 150ms and only for queries of 2+ characters that aren't k9s commands. Results are re-ranked with the other items client-side. The Command Bar opens no Watch streams.
- **Shell**: the `s`/`S` actions and the terminal (also on Reconnect) call `CheckExec` before connecting the exec WebSocket (§4.3).
- A stream that drops reconnects with backoff (0.5s up to 10s) and shows `reconnecting`. When the stream comes back, the Pane replaces its store with the new snapshot once `SYNCED` arrives.

### 8.3.0 Table columns (`features/table`)

- A `TableColumn` (`columns.ts`) is all that is known about a column but its drawing: `key`, title, `text` as shown, `number` to compare, `sort` value and width. `viewColumns` lists those a table shows.
- The table, `column:value` filters, sorts, the sort picker and the Markdown export all read cells through it, so what is shown is what filters and sorts (`columns.test.ts`). A deleting row reads, filters and sorts as `Terminating`.
- `key` is its only id, in Layouts, filters and sorts.
- `cells.tsx` draws the cells; `fit.ts` shares the width out.

### 8.3.1 Selection model (bulk actions, user-specs §7.6)
- Per Pane (`tabId|paneId`), runtime only, in `features/table/selection.ts`: `{content, marked: Set<rowId>, anchor, base}` with a pure reducer (`toggle`, `extend`, `all`, `clear`, `prune`, `content`). `rowId` = `summaryKey` (`<context>|<uid>`, same as the feed and the table).
- `content` is the Pane's watch key. A different key clears the Selection. After each feed update (once synced), `prune` drops ids no longer in the feed, so live updates keep the Selection and deleted rows drop out.
- `extend` marks `base ∪ rows[anchor..to]`, where `base` is the Selection before the range started, so a Shift-range can shrink again. The anchor is the last toggled row, or the cursor row.
- Separate from the cursor row (`Tab.selection`). When nothing is marked, actions use the cursor row exactly as before.
- **Actions** (`features/actions`, user-specs §7). Each action is one module in `features/actions/defs/` exporting an `ActionDef`: keys, label, `mutating`, the capability it `needs` (`Kind.capabilities`, none for every kind), `run` on one resource and, for a bulk action, `bulk` on a Selection. A mutation's request helper (`doScale`, `requestCordon`…) and its dialog component sit next to it. `ACTIONS` (`actions.ts`) lists them in menu order.
  - `actionsFor({context, kind}, readOnly)` gives the ones a menu shows (the Command Bar, the status-bar hints).
  - `actionTargets(row, marked, lookup)` / `useActionTargets` (`targets.ts`) turn the cursor row and the marked rows into what actions run on: the targets, the bulk actions offered, and the read-only state of the row's, the Selection's and the targets' own Contexts (a fleet Tab mixes them).
  - `actionBindings(tab, targets)` gives a Pane's key bindings: the cursor row's actions, and with marked rows the bulk actions, which take their keys (ResourcePane, Problems, Timeline). In a read-only Context a mutating binding stays but is hidden, so its key shows the read-only toast.
  - `runAction` refuses (returns false) an action that doesn't apply to the target's kind, whoever calls it. `runBulkAction` leaves out the rows of read-only Contexts before the action's `bulk`. No two actions that apply to one kind share a key (tested).
  - Dialogs (`features/dialogs/Dialogs.tsx`) is a host: `DIALOG_VIEWS` maps each `Dialog` type of `store/ui.ts` to its component (with the action or feature that opens it) and its instance key.
- **Confirmation** (`features/actions/confirmation.tsx`, US-7.2, US-7.6.6, US-12.2): every dialog that mutates asks `useConfirmation({targets, verb, mutating?, mode?})` for its Protected Context confirmation: one target → type its name; several (or a bulk action, `mode: "phrase"`) → type `<verb> N` (`(k protected)` in a fleet Selection). It returns the box, the footer hint, whether the main button takes the focus, `satisfied`, and the `confirm_name`s to send (one target: the typed name; several: each request names itself via `bulkConfirmName`). A non-mutating custom command never asks for typing; `typingRequired` gives `requestRun` the same rule. The rule itself is the pure `confirmationState` (tested); protection comes from the cached Contexts, the Backend refusing a missing or wrong `confirm_name` anyway.
- Bulk mutations (`features/actions`): `runBulk` (≤ 4 in flight, results in input order, per-item state callback) and `mutateAll`. A `Mutation` (`mutation.ts`, one in the `defs/` module of each action) holds its request and its wording; `mutate` runs it on one resource, `mutateAll` on a Selection, and `BULK` lists those a Selection can take. In a Protected Context the dialog requires `bulkPhrase(verb, n)` (`delete 5`), then each request carries `confirm_name = <its own name>`, so the Backend contract is unchanged.
- **Targets across Contexts** (fleet Tab, US-7.6.7). Protection is per target: `protectionOfTargets` gives `{protected: any, readOnly: all, protectedCount, contexts}`.
  - When some targets are protected and some aren't, the phrase becomes `delete 3 (2 protected)`.
  - `writableTargets` drops read-only targets before any dialog. Bulk actions, custom commands and drain all use it.
  - Each request is sent to its target's Context with `bulkConfirmName(target)`. The summary toast comes from `bulkSummary`.
- Bulk logs open one dock Logs pane with `target` = the first resource and `opts.refs` = the rest, sent as `LogsRequest.refs`.

### 8.3.1b Primary views (`features/panes/primaryViews.tsx`)
- A **Primary view** is shown as a Tab's Primary Pane instead of a kind's table: Problems, Timeline, Port-forwards. Each is a pseudo-kind `{group: "ketui.dev", kind: <Name>}`, so it is saved with the Tab and is a page of the back history like any kind.
- The registry (`PRIMARY_VIEWS`) declares, per view: its pseudo-kind, label and icon (page history, back trail, Layout edit mode), its Layout rule (`selection`: the Tab shows the selected resource kind's Layout with the view as its Primary Pane; `none`: the view fills the Tab), how it renders, how it finds its selected resource's Summary (`item`, for Containers / Metrics), and its App Command (open from the Command Bar, toggle with its key). TabView, LayoutView, `layoutKindOf`, edit mode, visits and the history panel ask `primaryViewOf(kind)`; no module outside a view tests for it.
- **Lists** (`features/panes`): `listKeys` has the keys of every list (move, page, first / last, `/` and Esc for the filter), `markKeys` those of the Selection, and `unreadable` what a Pane shows when its rows can't be read (forbidden, credentials, not found).
  - `useRowCursor` is the cursor of a resource Pane: it follows its resource, goes to a neighbour when it vanishes, and stays on the first row while the list loads.
  - `useCursorVisible` keeps the cursor row in view when it moves or when the list gets shorter (a panel opens), in every list. The virtualizer doesn't: the sticky header hides one row from its arithmetic.
  - `useSelectionList` is that of the views whose row drives the Linked Panes (Problems, Timeline), where several rows can stand for one resource. It keeps the Tab's selection in step; Enter drills in.

### 8.3.2 Problems view (`features/problems`, user-specs §15)
- One `WatchProblems` stream per (Context, Namespace Scope), ref-counted and kept 20s after its last user (`store.ts`), shared by the status-bar badge and the view; it reconnects with backoff like a Pane.
- The view is the Primary Pane content of a Tab through the pseudo-kind `{group: "ketui.dev", kind: "Problems"}` (`PROBLEMS`): it is saved in `ui_state_json` and pushed on the drill-in history like any kind, so `Esc` / `Backspace` / `!` go back. `TabView` renders `ProblemsPane` instead of a `ResourcePane` for it, opens no kind Watch, and takes the Layout of the **selected problem's resource kind**; `Tab.selection.primary` is that resource, so the Linked Panes (and the Containers pane, fed from the problem's Summary) follow it unchanged.
- Rows are keyed by resource + reason (a resource can have several event problems). `Enter` = `drillIn` to the resource. Action keys come from `actionBindings` with the problem's Summary.
- Its own virtualised table (`ProblemsTable.tsx`, TanStack Virtual); columns drop by pane width (kind < 700px, count < 600px, namespace < 720px or single-namespace scope).

### 8.3.3 Port-forward (`features/portforward`, user-specs §17)
- `Shift+F` is the `port-forward` action (`mutating`, so hidden in read-only Contexts, applies to Pods, Services and apps workloads). It calls `CheckPortForward`; not allowed → error toast with `reason`; else the `port-forward` dialog with the response (ports, pod, `needs_confirmation`).
- One `WatchPortForwards` stream (every Context), shared by the badge and the list, kept 20s after its last user, reconnecting with backoff (`store.ts`).
- The list is the Primary Pane content of a Tab through the pseudo-kind `{group: "ketui.dev", kind: "PortForwards"}` (`PORTFORWARDS`), like the Problems view (saved, in the drill-in history). `TabView` renders `PortForwardsPane` instead of the Layout (no Layout, no Linked Panes; `Ctrl+L` says so). Its Selection uses `features/table/selection` keyed by port-forward id, pruned as sessions disappear.
- The dialog's suggested local port skips the local ports of running port-forwards.

### 8.3.4 Custom commands (`features/commands`, `store/commands.ts`, user-specs US-7.8)
- **The list**: `commandsLoop` in the Backend monitor keeps a `WatchCommands` stream in `useCommands`. A distinct `error` shows one toast.
- **Which commands are offered**: `commandsFor(kind, readOnly)` returns the commands that apply to the kind. It leaves out mutating commands in read-only Contexts, and built-in commands whose program is missing.
- **The `.` key**: in `ResourcePane` (cursor row, or the Selection) and `ProblemsPane`, `.` opens the overlay `{type: 'run-menu', targets}` (`RunMenu`, modal scope `overlay:run-menu`). The command keys and `↵` / `↑↓` / `j k` are bound in that scope.
- **Command line preview**: `previewArgv` renders the simple variables on the client: name, namespace, Context, kind and group, `FluxKind`, and `Version` / `Resource` from the Context's kinds. Others (`Kubeconfig`) stay as written. The Backend's rendering is authoritative: `started.argv`.
- **`requestRun`**:
  1. Refuses read-only Contexts and missing programs, and skips targets the command doesn't apply to.
  2. Opens the `run-command` dialog (command line preview; the name, or the `<label lowercased> N` phrase, in a Protected Context) when `confirm` is set, or when a mutating command runs in a Protected Context.
  3. `executeRun` starts one run per target. With several targets, a `limiter(4)` holds the extra runs in state `queued`. Each run carries its own `confirm_name`, like bulk mutations.
- **Runs**: `useCommandRuns` holds one `CommandRun` per run: argv, output chunks (consecutive chunks of the same stream merged, the last 1M characters kept), and state `queued` / `running` / `ok` / `failed` / `cancelled`, with the code and duration. `cancelRun` aborts the stream.
- **The dock pane**: output `dock` opens a dock pane `{type: 'command', target, opts: {runs, label, commandId, refs}}`. A re-run of the same command on the same resources reuses that pane.
- **Cleanup**: `startRunsGc` (started with the state saver) cancels and forgets the dock runs that no dock pane references any more. Dock panes aren't persisted, so a reload drops them.
- **Toasts**: one per run (success with the last output line; failure with the exit code, error or last line), or `showBulkToast` for several.

### 8.3.4b Edit session (`features/editor/editSession.ts`, `unsaved.ts`, user-specs US-7.1)
- An `EditSession` is the edit of one resource in one dock pane, without Monaco: load, change, apply, conflict, re-open on latest, discard. `EditPane` draws it and holds only what it shows (editor or diff).
- `unsaved.ts` knows which dock panes hold unsaved edits. Everything the user does that removes dock panes calls `mayDiscard(panes)` first. A fleet Tab that loses a member (gone from the kubeconfig) closes its dock without asking.

### 8.3.5 Field docs (`features/editor/schemaDocs.ts`, `FieldDocs.tsx`, user-specs US-7.12)
- **Source**: the `json_schema` of `GetSchema` (§7), through `useKindSchema`: when the docs open in a YAML pane, or with the edit pane.
- **Path under the cursor**: `useCursorPath(editor, enabled)` listens to the Monaco editor's cursor, content and model changes (60 ms debounce). `yamlPathAt(text, offset)` parses the text with `yaml` and walks the node ranges down to the pair or item under the cursor. A cursor in a line's indentation, past its end or on a list dash counts as on the line's first key. Broken YAML still gives the path up to the broken node.
- **Resolution**: `explain(schema, path)` follows `$ref` (`#/definitions/` or `#/components/schemas/`) and merges `allOf`, which is how k8s wraps a ref together with its description and default. A key goes to `properties`, else to `additionalProperties` (map entries); an index goes to `items`.
  - It returns the name, the `kubectl explain` type label, required (from the parent's `required`), description, enum, default (empty objects omitted), format, and the sub-fields. A list shows its items' fields.
  - A list item or a map entry without its own description gets the list's or the map's.
  - An unknown key stops the walk. It is flagged only when the schema lists its fields and doesn't have `x-kubernetes-preserve-unknown-fields`.
- **Panel**: `FieldDocs` is a 340 px aside on the right of the editor. Clicking a sub-field or breadcrumb sets a "browse" path that the next cursor move resets. In the edit pane it follows the edit editor or the diff's right side, and is hidden during a conflict.
- **Toggle**: `Shift+K` (pane scope) or the toolbar's **Docs** button flips the `yaml` / `edit` pane's `opts.docs`. The mock's schemas (`mock/yaml.ts`) carry shortened upstream descriptions.

### 8.3.6 Timeline view (`features/timeline`, user-specs §18)
- **Data**: the Tab's events watch, the same feeds a Primary Pane on Events opens (`primaryFeedSpecs(tab, EVENT)`, one per Context in a fleet Tab). No new RPC: an `EventDetail` has the type, reason, message, count, involved object, `last_seen` and `first_seen` (`firstTimestamp`, else `eventTime`, else `last_seen`).
- The view is the Primary Pane content of a Tab through the pseudo-kind `{group: "ketui.dev", kind: "Timeline"}` (`TIMELINE`), like the Problems view: saved in `ui_state_json`, pushed on the drill-in history, rendered by `TimelinePane` instead of a `ResourcePane`, and the Tab takes the Layout of the **selected lane's resource kind** (`Tab.selection.primary`). Its `primaryItem` is that resource's Summary when a feed has it (`findSummaryInFeeds`); the Containers view finds a pod's own.
- **Lanes** (`buildLanes`, `timeline.ts`): events whose `last_seen` is in the window (default 1 h, then 30 and 15 min), grouped by involved object (uid, else kind/namespace/name, per Context), most recent `last_seen` first. Times later than now (clock skew) are clamped to now. Rebuilt when a feed changes and on the shared 5 s age clock.
- **Axis**: ticks on round clock times (1, 2, 5, 10, 15 or 30 min steps, at most 7, or 4 below 700 px), none under the "now" label. An event is drawn at `last_seen`, with a bar from `first_seen` when `count > 1`; both clamped to the window.
- Window and warnings-only are view state (not saved). The filter is the Primary Pane's (`tab.primary.filter`).

### 8.3.7 Settings and accents (`features/settings`, `features/contexts`, user-specs §19)

- `SETTINGS_SECTIONS` (`sections.ts`) lists the sections: id, label, icon and component. `SettingsDialog` only draws the menu and the chosen one, so a new section is one entry.
- `features/contexts/contextSettings.ts` holds the calls that save a Context's settings, shared with the Command Bar. Nothing is applied locally: the change comes back through `WatchContexts`.
- **Accents.** `ACCENTS` (`accent.ts`) names the colours; `index.css` gives each a hue and a chroma, and each theme gives the lightness. `data-accent` recolours an element and all it holds.
  - `App` sets it on `<html>` from the active Tab.
  - `contextTone(context, plain)` gives the props that colour one Context's name.

### 8.3.8 Diagnostics (`features/diagnostics`, user-specs §20)

- `DiagnosticsPanel` is drawn by `App` between the Tabs and the status bar, not in a Tab: a Primary view would hide the Pane that is slow, and the dock is emptied when its Tab changes Context. `useUi.diagnostics` says whether it is open; it isn't saved.
- Two shared streams (`store.ts`), kept 20s after their last user: the tasks, always read by the status-bar badge, and the logs, read while the panel is open.
- `ongoingRows` (`tasks.ts`) sorts the tasks and makes one row of a Context's queued requests. A task is `slow` after 5s and `stuck` after 20s.

### 8.4 `ui_state_json` (owned by the Frontend, versioned)
```ts
{ v: 2, activeTab: string, tabs: Array<{ id, name?, context, fleet?: string[], namespaces: string[],
  primary: { kind: KindRef, filter?: string }, overrides?: Record<paneId, {namespaces}>,
  presets?: Record<kindKey, string>,                 // chosen preset per kind
  drafts?: Record<kindKey, { preset: string, root: LayoutNode }> }>,  // unsaved Tab tweaks
  theme?: 'light'|'dark'|'system',
  visits?: Array<{ context, fleet?: string[], kind: KindRef, namespaces: string[], filter?, selected?: SelRef, at: number }>,
  bookmarks?: Array<{ filter: string, page?: { kind: KindRef, namespaces: string[] } }> }
```
`bookmarks` (user-specs US-5.12, `store/bookmarks.ts`) are last used first, capped at 100, keyed by filter and page. `tabActions.setPrimaryKind` keeps a filter equal to a bookmark without a `page`: the rule reads the saved list, so a Tab holds no extra state. Malformed entries are dropped on load.

`visits` is the page history (user-specs US-5.9, `store/visits.ts`), most recent first, capped at 200, keyed by Contexts (the fleet members, or the Context) + kind + sorted namespaces. A saved `selected` without a `context` (older saves) takes the visit's. A `fleet` that is malformed, or whose first member isn't `context`, is dropped. A recorder subscribed to the tabs store upserts the active Tab's page on every change, so the entry carries the latest filter and cursor row; reopening one calls `tabActions.restore` (pushing the back history) or opens a new Tab for another Context. Malformed entries are dropped on load. It is saved, debounced by 1s, through `StateService.SaveState`. Drafts' `root` is the protojson of `LayoutNode`. `overrides` are keyed by **Pane key**: `primary` for the Primary Pane (whatever its id), else the Pane id. v1 state migrates on load: `overrides["0"]` (the only override the UI ever set) becomes `overrides.primary`, other indexes and `splitters` are dropped, and every Tab starts on the default preset.

`keepUiState` (`store/savedUi.ts`) restores the state at start, then saves each change; `store/persist.ts` is only the format.
- A failed read is asked again, with backoff, while the loading screen says why. Nothing is written before the state was read.
- An empty or corrupt state starts fresh: one Tab on the current Context.
- The state of a newer version (`v` > 2) is left alone: the window starts fresh, says so, and saves nothing.

### 8.4.1 Layout rendering and edit mode (`features/layout`, user-specs §16)
- `layout/tree.ts`: pure, tested operations on the proto `LayoutNode` tree: `split(id, dir)`, `remove(id)` (collapses single-child splits), `move(id, targetId, edge)`, `resize(path, delta)`, `setView`, `setSource`, `setColumns`, `effectiveSource(id)` (the default rule of §5.1), `validate` (mirror of the Go rules, so edit mode can show errors before Save), id generation.
- `LayoutView.tsx` renders the tree recursively with resizable panel groups; each leaf renders its Pane View component (`ResourcePane` for primary/relation, `ContainersPane`, and dock-style `LogsPane`, `YamlPane` read-only, `DescribePane`, `GraphPane`, a metrics view) inside the common pane frame. Pane View components lazy-load as in the dock.
- Selection flows by Pane key (`primary`, else the Pane id): `Tab.selection[key]` (a `SelRef`; a `containers` Pane's carries the pod plus `container`). A Pane's input is the selection of its effective source. Until that source is *engaged* (focused, or on the source chain of the focused Pane), or while its selection doesn't fit the view (e.g. `pv` for a Pod), the input falls back along the source chain to the Primary Pane: moving focus back to the Primary Pane goes back to its resource (US-5.3), and an unfocused `pods` Pane doesn't leave its followers empty. A container selection drives a `logs` Pane's container; every other view takes the pod. Logs Panes debounce input changes by 300ms; a Pane whose input doesn't fit its view shows the hint of user-specs §16.1.
- The Layout in effect for a Tab and kind = the Tab's draft (when `draft.preset` is the chosen preset: a draft stays with its preset while `Alt+L` cycles), else the chosen preset, else the first preset. The Layout record is the kind's own, else the default Layout (`kind: {}`): Save / Save as on a kind without its own Layout write to the default Layout. Edit mode works on a copy and commits it to `drafts` on `Enter` (refused while `validate` reports errors; a draft equal to its preset is dropped); Save / Save as / Revert / Delete call the StateService RPCs and clear the draft. In the Problems view the Layout is the selected problem's kind.
- Edit mode is a modal key scope above the Panes; pickers (`v` view, `f` source, `c` columns) are popovers over the focused Pane, the view / source ones cmdk lists. A split adds a Pane with no view and opens the view picker (`Esc` cancels the split); the new Pane is named after its view (`logs`, `pods-2`…). Mouse: splitters resize; dragging a Pane's edit header shows a drop preview on the nearest edge of the Pane under the pointer and moves it there (`tree.move`).
- Layout menu = Command Bar entries in the `Layout` group: `:layout` lists Edit Layout…, Save preset, Save as new preset… (`:layout save-as <name>`), Revert, Delete preset / Reset to built-in, and the presets (`:layout <preset>` jumps). The Primary Pane header shows the preset name (with a "modified" dot) and opens `:layout` on click.
- `GetLayoutsResponse.load_error`: one error toast per distinct message.
- Splitter drags and table sort clicks write the draft too (no edit mode needed), so they show the "modified" dot and can be saved.
- The dock remains for on-demand views (`l`, `s`, `y`, `e`, `g` on the cursor row).

### 8.5 Keyboard
- **App Commands** (`app/appCommands.ts`): one list gives both the global keys (`appKeyBindings`, App's `global` scope) and the Command Bar's Commands group (`appPaletteItems`). An entry has a label, keywords, `aliases` (an exact `:alias` ranks it first), global `keys` (and `inputKeys` that also work while typing), `run` for the Command Bar and `onKey` when the key differs (`!` and `T` toggle back, the entry only opens). `withoutTab` marks the ones that also work with no Tab open, by key and in the Command Bar. Hints are written from the first key (`keyLabel`); entries whose key belongs to a Tab (`n`, `Esc`) or is a `:` command give a `hint`. Tested: no key twice, none shared with an action, every hint a real key.
- One global key dispatcher with scoped keymaps; the deepest active scope wins.
- While focus is in a text field, only bindings marked `inInput` run (`Esc`, `Ctrl+K`, `Alt+T`…). In xterm or Monaco only bindings marked `inEditor` run (`Alt+Q`, `Alt+R`, `Ctrl+S`, the Command Bar on `Ctrl+Shift+K` / `⌘K`): the shell and the editor need the rest. While typing, an `Alt` key whose `key` is a character other than its physical letter or digit (`⌥5` → `[`) is never a shortcut (`altTypesCharacter`).
- Every binding is registered with a description, and the `?` overlay is generated from those registrations.

## 9. Testing
- **kube, performance** (`task perf`, build tag `perf`): opens kinds on a simulated big cluster (slow link, busy API server, one API group that answers late) and fails when the first rows are late.
- **kube**: unit tests with `k8s.io/client-go/dynamic/fake` and fake informers covering Summaries, health, Relations, graph, and the eager/lazy/idle lifecycle (with a fake clock).
- **server**: `httptest` tests covering security (Host, Origin, token, cookie), protection middleware, Apply conflict, the exec WebSocket framing (against a fake executor), and port-forward resolution, reconnects, failure and stop (against a fake `PFDialer`).
- **daemon**: launcher reuse/restart logic against a fake Backend.
- **web**: vitest plus Testing Library against the mock transport, covering the keyboard dispatcher, Pane store reducer, and Command Bar ranking.
- **Contract cases** (`testdata/contract/`): JSON cases that both the Backend (`internal/kube/contract_cases_test.go`, `internal/config/contract_test.go`) and the web side (`web/src/api/mock/contract.test.ts`) must pass: an object's Summary and Problem, pod status, HPA columns, each kind's capabilities, columns, Relations and built-in Layout Presets, and the Layout rules (validity, default sources). The web tests run against the mock, so a rule changed in the Backend fails here until the mock follows it.
- **Service list** (`web/src/api/services.ts`): every Backend service the web calls, by name. `client.ts` builds one client per entry, and the mock must implement every entry (`MockServices`), so a new service fails to compile until the mock has it.
- **Real clusters are READ-ONLY during development.** No mutating call may be made against a real kubeconfig Context. Mutations are tested only with fakes.
