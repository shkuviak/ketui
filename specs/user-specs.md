# KETUI — User Specs

What the user sees and does. Terms in **bold** are defined in [GLOSSARY.md](../GLOSSARY.md). The overview is in [summary.md](summary.md).

Guiding rule: **every action can be done from the keyboard in a few keystrokes**. The mouse works everywhere, but nothing requires it.

---

## 1. Launching

**US-1.1** As a user, I run `ketui` and the app opens in my browser within a second. If it ran recently, it shows data straight away from the warm cache.
- If the Backend isn't running, `ketui` starts it. If it is running, `ketui` reuses it.
- If the running Backend is a different version, it is restarted silently.
- `ketui --no-open` prints the URL instead of opening a browser, for use over SSH. The URL contains the session token.

**US-1.2** On first launch (no saved state), I get one **Tab** on my kubeconfig's current **Context**, scoped to that Context's default namespace, showing Pods.

**US-1.3** On later launches, my Tabs come back exactly as I left them: Context, **Namespace Scope**, Primary Pane kind, Layout, and which Tab was active.

**US-1.4** If my kubeconfig changes (a new Context, or a Context removed), the Context list updates without a restart. A Tab whose Context no longer exists shows a clear error with a "choose another Context" action.

---

## 2. Screen layout

```
┌─ Tabs ───────────────────────────────────────────────────────────────┐
│ [prod-eu ⛔ payments] [staging · all ns] [+]                          │
├─ Primary Pane ─────────────────────┬─ Linked Pane (pods) ───────────┤
│ Deployments  (payments)  / filter  │ api-7f9c-x2 ● Running  ▁▃▅▂    │
│ ▸ api        3/3  ● ok      12d    │ api-7f9c-k1 ● Running  ▁▂▂▃    │
│   worker     1/2  ◐ progressing    │ api-7f9c-p0 ✖ CrashLoop        │
│   cron       0/0  ○             3h ├─ Linked Pane (events) ─────────┤
│                                    │ 2m  Warning BackOff  api-7f9c… │
├────────────────────────────────────┴────────────────────────────────┤
│ prod-eu ⛔ │ ns: payments │ ● synced │ deploy:api │ ? help  ⌘K cmd   │
└──────────────────────────────────────────────────────────────────────┘
```

- **Tab bar**: each Tab shows its Context, its Namespace Scope and a red ⛔ marker if the Context is **Protected**.
- **Panes**: the Primary Pane is on the left and Linked Panes are stacked on the right. Splitter positions can be resized and are remembered per Layout.
- **Status bar**: Context, Namespace Scope, connection/cache status (`syncing…`, `synced`, `reconnecting`, `forbidden`), the current selection, and hints.
- Light and dark themes follow the OS, with a manual override.

---

## 3. Tabs

**US-3.1** I open a new Tab with `Alt+T`. It asks for a Context through a fuzzy picker, with the current Context preselected.
**US-3.2** I switch Tabs with `Alt+1…9` or `Alt+←/→`, and close one with `Alt+W`.
**US-3.3** To compare clusters, I open two Tabs on different Contexts. A Tab never mixes Contexts.
**US-3.4** I can rename a Tab by double-clicking it or with `:rename <name>`.

---

## 4. Namespace Scope

**US-4.1** `n` opens a namespace picker for the current Tab. I can pick one namespace, several (`Space` toggles), or "all".
**US-4.2** All Panes in the Tab follow the Tab's scope, unless a Pane has been overridden. An overridden Pane shows a small "ns: …" badge in its header.
**US-4.3** When a Relation leads to a resource outside the scope, for example a ConfigMap in `shared`, that resource is still shown but dimmed and labelled with its namespace.
**US-4.4** Cluster-scoped kinds (Nodes, Namespaces, PersistentVolumes, CRDs…) ignore the namespace scope.

---

## 5. Panes, Layouts and navigation

**US-5.1** The Primary Pane lists the resources of one kind as a table. Columns depend on the kind; for custom resources they come from the kind's declared columns. Tables stay smooth with 10,000+ rows.
**US-5.2** When I select a row, the **Linked Panes** update immediately to show that resource's related resources, according to the kind's **Layout**:

| Primary kind | Default Linked Panes |
|---|---|
| Deployment / StatefulSet / DaemonSet / ReplicaSet | Pods → Events |
| Pod | Containers & logs → Events |
| Service | Pods (selected-by-service) → Events |
| Node | Pods on node → Events |
| ConfigMap / Secret | Pods mounting it |
| PVC | Pods mounting it → PV |
| Job / CronJob | Jobs / Pods → Events |
| Any other kind (incl. custom resources) | Owned resources → Events |

**US-5.3** Selection chains: if I focus the Pods Linked Pane and select a pod, the Events pane switches to that pod's events. Moving focus back to the Primary Pane goes back to the deployment's events.
**US-5.4** `Tab` / `Shift+Tab` move focus between Panes. `Enter` on a row in a Linked Pane **drills in**: that resource becomes the Primary Pane's kind, with the row selected. `Esc` / `Backspace` goes back up the drill-in history.
**US-5.5** `/` filters the focused Pane as I type, by fuzzy name match, or `label=value` for label selectors. `Esc` clears the filter.
**US-5.6** Clicking a column header sorts by it. `Shift+O` opens a sort picker.
**US-5.7** Health is shown as a coloured dot and a short status: ● ok, ◐ progressing, ▲ warning, ✖ error, ○ unknown. Rows update live, briefly highlighting what changed.
**US-5.8** I can override Layouts in `~/.config/ketui/layouts.yaml`, choosing which Linked Panes, in what order, with which Relation. Changes are picked up live.

---

## 6. Command Bar

**US-6.1** `Ctrl+K` or `:` opens the Command Bar.
**US-6.2** Typing fuzzy-searches, all at once:
- **kinds**: `deploy` → switch the Primary Pane to Deployments
- **resources** in the current Tab's cache: `api-gat` → jump to that deployment, selected
- **commands**: `scale`, `restart`, `logs`, `graph`, `new tab`, `namespace`, `context`, `theme`, `help`…
- **Contexts**: `ctx staging` → open or switch to a Tab on that Context

**US-6.3** k9s syntax works: `:pods`, `:deploy`, `:svc`, `:ns`, `:ctx`, plus `:pods payments` to also set the namespace.
**US-6.4** Recently used entries rank first.

---

## 7. Actions on the selected resource

Shortcuts depend on the kind and are always listed in the `?` help overlay and the status bar.

| Key | Action | Applies to |
|---|---|---|
| `y` | View YAML (read-only, Monaco) | all |
| `d` | Describe (key info, conditions, related events) | all |
| `e` | Edit YAML (Monaco, schema validation) | all |
| `l` | Logs | pods, workloads (pick a pod) |
| `s` | Shell (exec) | pods |
| `s` | Scale | deployments, statefulsets, replicasets |
| `r` | Rollout restart | deployments, statefulsets, daemonsets |
| `Ctrl+D` | Delete | all |
| `g` | Toggle the Graph Pane for the selection | all |
| `c` | Copy name (`Shift+C`: copy the `kubectl` reference) | all |
| `?` | Help overlay | — |

**US-7.1 Edit**: `e` opens the YAML in an editor Pane. `Ctrl+S` applies it.
- If the resource changed in the cluster since I opened it, I get a **conflict** message showing what changed. I can re-open it on top of the latest version, keeping my edits as a diff, or discard them.
- Schema errors are underlined before I apply.

**US-7.2 Delete**: a confirmation dialog shows what will be deleted. `Enter` confirms in a normal Context.
**US-7.3 Scale**: a small input pre-filled with the current number of replicas. `Enter` applies.
**US-7.4 Restart**: confirmation, then progress shows in the row's status.
**US-7.5** Results show as toasts (success or error text from the cluster). Permission errors ("forbidden") are shown as they are, never swallowed.

---

## 8. Logs

**US-8.1** `l` opens a Logs Pane for the selected pod, following by default and showing the last 500 lines.
**US-8.2** Inside the Logs Pane:
- `f` toggles follow
- `w` toggles wrap
- `t` toggles timestamps
- `/` searches and highlights, with `n`/`N` to move between matches
- `p` switches to the previous container instance
- `c` chooses the container (or "all containers", with each line prefixed by its container)

**US-8.3** For a workload, `l` asks which pod, or "all pods", in which case lines are interleaved and prefixed by pod name.
**US-8.4** Lines with ANSI colours are rendered in colour. Scrolling up pauses follow automatically, and `G` resumes it.

---

## 9. Shell (exec)

**US-9.1** `s` on a pod opens a terminal Pane (xterm.js) running a shell in the first container: `bash` if it exists, otherwise `sh`. `Shift+S` lets me choose the container and the command first.
**US-9.2** The terminal supports resizing, copy/paste and colours. Closing the Pane ends the session. If the pod dies, the terminal shows "session ended" and stays open for scrollback.

---

## 10. Graph Pane

**US-10.1** `g` opens a Graph Pane centred on the selected resource. It shows its Relations two levels deep, for example Service → Pods ← ReplicaSet ← Deployment, plus each pod's Node, ConfigMaps, Secrets and PVCs.
**US-10.2** Nodes are coloured by health and update live. Resources outside the namespace scope are dimmed.
**US-10.3** Clicking a node, or pressing `Enter` on it with arrow-key navigation, selects it in the Tab: the Linked Panes follow. Double-clicking re-centres the graph on it.
**US-10.4** The graph lays itself out automatically (layered, left to right) and can be panned and zoomed. `0` re-fits it to the view.

---

## 11. Metrics

**US-11.1** When metrics-server is available, Pod and Node tables show CPU and memory columns with a small sparkline of the last ~15 minutes, plus usage as a % of requests and limits.
**US-11.2** Without metrics-server, those columns are hidden and nothing errors.

---

## 12. Protected Contexts

**US-12.1** Contexts whose names contain `prod` are Protected by default. I can toggle protection on any Context with `:protect` / `:unprotect`, or in Context settings.
**US-12.2** In a Protected Context, delete, scale, edit-apply, restart and exec ask me to **type the resource's name** to confirm.
**US-12.3** A Protected Context can also be made **read-only**. Mutating actions are then hidden and shortcuts show a "read-only Context" toast.
**US-12.4** Protected Tabs show ⛔ in the tab bar and the status bar has a red accent.

---

## 13. Errors and degraded states

**US-13.1** Cluster unreachable: the Tab keeps showing the last known data, dimmed, with a `reconnecting…` status. It recovers by itself.
**US-13.2** Forbidden (RBAC): a Pane that can't list its kind shows "No permission to list <kind> in <ns>" instead of a table. Other Panes keep working.
**US-13.3** Backend gone (crash, or killed): the app shows a full-screen "Backend disconnected — reconnecting…" overlay and reconnects by itself when the Backend comes back.
**US-13.4** Credentials expired (for example an expired OIDC token): the message names the Context and suggests re-running the login. The UI never prompts for credentials itself.

---

## 14. Keyboard summary

| Key | Action |
|---|---|
| `Ctrl+K` / `:` | Command Bar |
| `?` | Help overlay |
| `Alt+T` / `Alt+W` | New / close Tab |
| `Alt+1…9`, `Alt+←/→` | Switch Tab |
| `n` | Namespace picker |
| `Tab` / `Shift+Tab` | Focus next / previous Pane |
| `↑↓` / `j k` | Move selection |
| `Enter` | Drill in |
| `Esc` / `Backspace` | Back / close overlay / clear filter |
| `/` | Filter the Pane |
| `y d e l s r g c` | Actions (see §7) |
| `Ctrl+D` | Delete |
