# KETUI — Kubernetes Extended Terminal Interface

A tool inspired by k9s that is faster and has a better UX. The main goal is that **users save time**, through logical views and fast shortcuts. Terms in **bold** are defined in [GLOSSARY.md](../GLOSSARY.md). Architecture decisions are in [docs/adr](../docs/adr).

## Why not k9s
- It's slow: at startup, when switching views or namespaces (it re-lists everything), and on large clusters.
- Its UX could be much better: one view at a time, no visualisation of how resources relate.

## Features that set it apart
- **Tabs**: several workspaces, each bound to one **Context** and one **Namespace Scope**, restored on relaunch.
- **Linked Panes**: a **Primary Pane** plus panes that follow the current selection through **Relations**. For example: a deployment, then its pods, then the selected pod's events. Selection chains from one Pane to the next. Each resource kind has its own **Layout**; Layouts are built in and can be overridden in a YAML file.
- **Graph Pane**: a live graph of a resource and its Relations, coloured by status.
- **Command Bar**: a fuzzy palette over commands and resources that also accepts k9s-style `:kind`.
- Keyboard-first: every action has a shortcut, and the mouse is a bonus.

## Architecture
- A single Go binary, `ketui`, contains both the **Backend** and the web **Frontend** (ADR 0001, ADR 0002).
- The Backend speaks Connect-RPC on `127.0.0.1`, protected by a session token and `Origin`/`Host` checks, and on a unix socket for future native Frontends.
- The Backend outlives the Frontend. Each Context's watches are dropped after a per-Context idle timeout (10 minutes by default), and the process exits once no Context is warm. Frontend and Backend check their versions match when connecting.
- State (Tabs, Layout overrides, Protected flags) is stored in `~/.config/ketui/` and owned by the Backend.

### Backend
- One shared watch-based cache per Context and kind. Core kinds (pods, deployments, replicasets, statefulsets, daemonsets, services, events, nodes, namespaces) are watched eagerly, and only for Contexts in use. Other kinds are watched lazily and dropped when idle.
- It goes easy on the API server: initial lists use `resourceVersion=0`, there's a client-side rate limit per Context, lazy watches start only once a Pane has stayed on a kind, events are watched per namespace on large clusters, and full objects are fetched only on demand.
- It streams **Summaries**: a snapshot first, then add/update/delete changes. Custom resources get a **Generic Summary**.
- Exec (bidirectional) and logs are streams through the Backend. Port-forwards run in the Backend too, so they outlive browser tabs.
- Edits are applied with the object's original resourceVersion; if the object changed meanwhile the edit is rejected and the user can re-open it.

### Frontend
- React + Vite, Tailwind + shadcn/ui, TanStack Table + TanStack Virtual, React Flow (Graph Pane), xterm.js (exec inside a Pane), Monaco (YAML editing with schema validation), Zustand fed by Connect streams.
- CPU/memory sparklines appear inline when metrics-server is available.

## Safety
- **Protected Contexts** (by default, any Context whose name matches `prod`) require typing the resource's name to confirm a change. They can also be made read-only.

## v1 scope
Browsing, logs, describe/YAML, edit, delete, scale, rollout restart, exec, port-forward, Graph Pane, sparklines.

**Later**: a node/pod heatmap overview, the terminal TUI Frontend, opening a Tab in its own browser tab, rearranging Layouts interactively.
