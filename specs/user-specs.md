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
**US-5.8** Layouts are fully customisable: see §16.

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

### 7.6 Bulk actions

**US-7.6.1** I can mark several rows of a Pane, its **Selection**, and act on all of them at once:
- `Space` marks / unmarks the cursor row and moves down
- `Shift+↑/↓` and `Shift+click` extend a range from the last marked row
- `Ctrl/⌘+click` marks / unmarks one row
- `Ctrl+A` marks every row matching the current filter
- `Esc` clears the Selection first; with nothing marked it keeps its usual meaning (clear filter, then back)

**US-7.6.2** Marked rows are tinted and get a checkbox column. A bar under the Pane header reads `3 selected · Ctrl+D delete · r restart · l logs · s scale · c copy · Esc clear` (only the actions that apply), notes rows hidden by the filter, and the status bar shows the count.
**US-7.6.3** The Selection survives live updates; rows deleted from the cluster drop out. It is cleared when the Pane shows something else (other kind, Relation source or namespace).
**US-7.6.4** With a Selection, these keys act on every marked row:

| Key | Bulk action |
|---|---|
| `Ctrl+D` | Delete: one dialog listing the resources (scrollable), with the result per item |
| `r` | Rollout restart: workloads only; other marked rows are skipped, and the dialog says so |
| `s` | Scale: workloads only; the same replica count for all |
| `l` | Logs: pods and workloads interleaved in one Logs Pane, each line prefixed by its pod |
| `c` / `Shift+C` | Copy the names / the `kubectl` references, one per line |

`y`, `d`, `e`, `g` and Shell (`s` on a pod when nothing marked is scalable) stay single-target and use the cursor row. With nothing marked, every action applies to the cursor row as before.
**US-7.6.5** Requests run in the Frontend, at most 4 at a time, with a progress bar. One failure never stops the rest. A summary toast follows, e.g. `Deleted 5 · 1 failed (forbidden: …)`, with a **Details** action listing each failure. If anything failed, the dialog stays open with the result per item.
**US-7.6.6** In a Protected Context I type the action and the count, e.g. `delete 5` (the dialog shows exactly what to type), instead of one name. Each request is then sent with that resource's own name as its confirmation, so the Backend's rule is unchanged. In a read-only Context, bulk mutations show the read-only toast.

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
**US-8.5** Logs of a **Selection** (US-7.6.4) interleave every marked pod and every pod of every marked workload in one Logs Pane. A pod reached twice is streamed once; a resource that fails (e.g. gone) shows as an inline notice while the others keep streaming.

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
| `!` | Problems view (again: back) (§15) |
| `Alt+T` / `Alt+W` | New / close Tab |
| `Alt+1…9`, `Alt+←/→` | Switch Tab |
| `n` | Namespace picker |
| `Tab` / `Shift+Tab` | Focus next / previous Pane |
| `↑↓` / `j k` | Move selection |
| `Enter` | Drill in |
| `Esc` / `Backspace` | Back / close overlay / clear filter (`Esc` clears the Selection first) |
| `Enter` / `i` in a YAML or edit pane | Focus the editor; inside it every key goes to the editor, and `Esc` leaves it without leaving the pane (a second `Esc` goes back to the Primary Pane). An open find/suggest widget takes the first `Esc`. The pane toolbar shows which mode you are in. |
| `Space` / `Shift+↑↓` / `Ctrl+A` | Mark row / extend range / mark all filtered rows (§7.6) |
| `/` | Filter the Pane |
| `y d e l s r g c` | Actions (see §7) |
| `Ctrl+D` | Delete |

---

## 15. Problems view

The main question when something is wrong: **what is broken right now?** The Problems view answers it in one key, for the Tab's Context and **Namespace Scope**.

**US-15.1** `!` opens the Problems view in the current Tab, as do `:problems` (or "problems") in the Command Bar and a click on the status-bar badge. It takes the place of the Primary Pane and is part of the drill-in history: `Esc` / `Backspace` (or `!` again) goes back to where I was. A Tab left on the Problems view reopens on it.

**US-15.2** The status bar shows a badge with the number of errors and warnings in the Tab's scope, in their colours (`✖ 2  ▲ 5`). It is hidden when there are none, and updates live.

**US-15.3** Each row is one **Problem**: severity icon, kind, namespace (when the scope has several), name, reason (red for errors, amber for warnings), message, since (how long ago it started, or was last seen) and count (for events: how many times). The selected problem's full message is shown below the table. Most severe first, then most recent; clicking a header sorts by it, `Shift+O` opens the sort picker, and `/` filters by name, namespace, kind, reason or message. Tables stay smooth with thousands of rows.

**US-15.4** What counts as a Problem (see technical-specs §6.6):
- **errors**: crashing or un-pullable pods (CrashLoopBackOff, ImagePullBackOff, ErrImagePull, CreateContainerConfigError…), pods killed for memory (OOMKilled) in the last hour, failed or evicted pods, workloads with no ready replica, failed Jobs, lost volume claims, NotReady nodes
- **warnings**: pods pending for more than 5 minutes, running but not ready for more than 2 minutes, or restarted in the last 15 minutes; workloads short of ready replicas for more than 5 minutes or with a stuck rollout; claims pending for more than 2 minutes; nodes under memory/disk/PID pressure or cordoned; Warning events of the last hour, grouped per object and reason
- a resource and its own warning events are one row, not several: a crashing pod's `BackOff` events are counted in its row, and a more useful event message (such as the image pull error) replaces a generic one.

**US-15.5** Selecting a problem drives the Linked Panes with that resource's Layout (a pod shows its containers and events, a deployment its pods and events…), exactly as if I had selected it in a normal Primary Pane. `Enter` (or a double-click) jumps to the resource: the Primary Pane switches to its kind with the resource selected, and `Esc` comes back to the Problems view. The usual actions (`y d e l s r g c`, `Ctrl+D`) work on the selected problem's resource.

**US-15.6** When there is nothing wrong, the view says so calmly: a check mark and "No problems in <scope>".

---

## 16. Layouts

A **Layout** arranges the Panes shown for one resource kind as nested splits. Each Pane shows a **Pane View** and follows a **source**. A kind can have several **Layout Presets**. Terms are in the glossary.

**US-16.1 Pane Views.** A Pane can show any of these, and they update live as the selection changes:

| View | Shows for the selected resource |
|---|---|
| primary | the list of the Layout's kind (exactly one per Layout) |
| relation | a Relation table (pods, events, owned…) |
| logs | its logs: a pod's logs, or all pods of a workload or Service interleaved |
| yaml | its YAML, read-only |
| describe | its description |
| graph | its Relation graph |
| metrics | CPU and memory over time for a pod, node or workload |

When the selected resource doesn't fit the view (for example logs for a ConfigMap), the Pane shows a calm hint such as "Logs need a pod or workload", not an error.

**US-16.2 Sources.** Each Pane follows a source: the Primary Pane or another Pane. By default this is the nearest table Pane before it in the Layout.
- A logs Pane waits until the cursor has rested for 300ms before switching, so scrolling through 50 pods doesn't open 50 streams.
- A terminal is never a Pane that follows the selection. It stays something you open on demand in the dock (`s`).

**US-16.3 Edit mode.** `Ctrl+L` (or `:layout edit`) enters edit mode on the current Tab's Layout. Panes show their outline, view and source. On the focused Pane:

| Key | Action |
|---|---|
| `\|` / `-` | Split to the right / below (the new Pane asks for its view) |
| `x` | Remove the Pane (the Primary Pane can't be removed) |
| `v` | Choose the Pane View (and the Relation, for a relation view) |
| `f` | Choose the source |
| `c` | Columns: tick columns, reorder them with `Shift+↑/↓`, choose the sort and a default filter |
| `Alt+arrows` | Resize |
| `Shift+arrows` | Move to the neighbouring slot |
| `Tab` / `Shift+Tab` | Focus the next / previous Pane |
| `Enter` | Keep the changes (for this Tab) |
| `Esc` | Discard the changes |

With the mouse, you drag splitters to resize, and drag a Pane's header onto another Pane's edge to move it there.

**US-16.4 Saving.** Edits apply to the current Tab only, and the Layout name in the Pane header shows a "modified" dot. From the Layout menu (`:layout`, or clicking the Layout name) I can:
- **Save**: overwrite this kind's current preset, for every Tab;
- **Save as new preset…**: give it a name;
- **Revert**: go back to the saved preset;
- **Delete preset**: user presets only. A built-in preset that has been overridden goes back to its built-in version.

Sorting a table or resizing a splitter outside edit mode is a Tab tweak too, and can be saved the same way.

**US-16.5 Presets.** `Alt+L` cycles the current kind's presets, and `:layout <name>` jumps to one. The current preset's name shows in the Primary Pane header. The first preset is the default for new Tabs. Each Tab remembers its preset per kind.

**US-16.6 File.** Everything is stored in `~/.config/ketui/layouts.yaml` (technical-specs §5.1), which I can also edit by hand; changes are picked up live. If the file is broken, KETUI keeps the previous Layouts and shows an error toast that names the problem.

