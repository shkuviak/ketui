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

**US-1.3** On later launches, my Tabs come back exactly as I left them: Context, **Namespace Scope**, Primary Pane kind, Layout, and which Tab was active. If they can't be read yet, KETUI keeps trying and says so, and never replaces them. If a newer KETUI saved them, this window starts fresh, warns me and saves nothing.

**US-1.3b** KETUI finds all my kubeconfig files, like kubie: `~/.kube/config`, every `*.yaml` / `*.yml` in `~/.kube` (and `configs/`, `kubie/`), or the globs of my `~/.kube/kubie.yaml`, plus the files of `$KUBECONFIG`. Two files can both name their cluster `default` without mixing up clusters. If the backend already runs with other kubeconfig files (say I start `ketui` from a kubie shell), I get a warning and `ketui --restart` switches it.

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
- With no Tab open, `Alt+T`, `?`, Settings and the Command Bar still work. The Command Bar then lists the Contexts (picking one opens a Tab on it) and the commands that need no Tab.
- `Alt+D` duplicates the current Tab: a copy opens right after it, on the same Contexts, Namespace Scope, kind, filter, sort and Layout. The name, back history, selection and dock stay with the original.
**US-3.2** I switch Tabs with `Alt+1…9` or `Alt+←/→`, and close one with `Alt+W`. While I type in a field, `Alt+←/→` and `Alt+1…9` keep their text meaning (move by word, a typed character).
- In a shell or the YAML editor, keys belong to them: a shell's `Ctrl+K` or `Alt+T` is the shell's. Only `Alt+Q` (leave the shell), `Alt+R` (reconnect), `Ctrl+S` (apply an edit) and the Command Bar on `Ctrl+Shift+K` / `⌘K` reach KETUI.
- An `Alt` key that types a character (`⌥5` is `[` on a Mac with a French layout) types it; it is never a shortcut while typing.
**US-3.3** To compare clusters, I open two Tabs on different Contexts. A Tab mixes Contexts only when it is a fleet Tab (US-3.5).
**US-3.4** I can rename a Tab by double-clicking it or with `:rename <name>`.
**US-3.5** A **fleet Tab** shows several Contexts together, e.g. to find an old HPA in every cluster and delete it everywhere at once.
- **Opening one.** In the Context picker (`Alt+T`, or `:fleet` / "switch Context" for the current Tab), `Space` marks Contexts. `↵` on a marked one, or the **Open N Contexts together** item, opens them as one Tab. The first one marked is the Tab's Context: kinds, columns and the Command Bar's kinds come from it. The Tab starts on each member's default namespace.
- **The table.** The Primary Pane lists the kind in every member, with a **Context** column (Protected ones tinted). The filter also matches `context/ns/name`. The same name in two Contexts is two rows. Each Context serves its own preferred version of the kind.
- **Member states.** A strip under the Pane header shows each member's row count and state (loading, reconnecting, no permission, kind not served, credentials expired). A member that fails never hides or blocks the others' rows. Connection banners name only the members in trouble.
- **Scope and search.** The namespace picker lists every member's namespaces, and a scope applies wherever the namespace exists. The Command Bar searches resources in every member.
- **Everything else is per resource.** Linked Panes, YAML, logs, shell, describe, port-forward and single actions use the selected row's own Context.
- **Labels.** The tab bar, status bar and page title show `staging +2`. A tooltip lists the members. The Tab is shown as Protected if any member is, and as read-only only if all of them are.
- **Problems** stay per Context. `!` in a fleet Tab offers to open each member's Problems view in its own Tab.
- Fleet Tabs and their page history are saved like other Tabs. Picking one Context again turns the Tab back into a normal one.

---

## 4. Namespace Scope

**US-4.1** `n` opens a namespace picker for the current Tab. I can pick one namespace, several (`Space` toggles), or "all". The list is there as soon as the picker opens (the last one seen, brought up to date), and I can type the name of a namespace it doesn't have. Each change of scope (picker, `:pods kube-system`, the Command Bar's namespaces) is a step of the back history: `Esc` brings the previous scope back.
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
| HorizontalPodAutoscaler | Target (the workload it scales) → Events |
| HTTPRoute / GRPCRoute / TLSRoute | Policies → Backends → Events |
| Any other kind (incl. custom resources) | Owned resources → Events |

**US-5.3** Selection chains: if I focus the Pods Linked Pane and select a pod, the Events pane switches to that pod's events. Moving focus back to the Primary Pane goes back to the deployment's events.
**US-5.4** `Tab` / `Shift+Tab` move focus between Panes. `Enter` on a row in a Linked Pane **drills in**: that resource becomes the Primary Pane's kind, with the row selected. `Esc` / `Backspace` goes back up the drill-in history.
**US-5.5** `/` filters the focused Pane as I type, by fuzzy name match, or `label=value` for label selectors. `Esc` clears the filter.

**US-5.5b** The filter also takes **column filters**, `column:value`, separated by spaces and combined with each other and with the name or label part (all must match): `status:crash restarts:>3 api`.
- `column` is a column's header or key, case-insensitive, or a unique prefix of one (`st:`); `ns:` and `ctx:` stand for Namespace and Context.
- `value` matches as a substring; `=value` exactly; `>`, `<`, `>=`, `<=` compare numbers, ages (`age:>2d`, `age:<1h30m`) and quantities (`cpu:>200m`, `mem:>1Gi`, with live metrics).
- `!` negates: `status:!Running`.
- An unknown column matches nothing, and the empty table says which name is unknown. Only the name part highlights matches in the Name column.
**US-5.6** Clicking a column header sorts by it. `Shift+O` opens a sort picker.
**US-5.7** The Primary Pane's header shows where `Esc` / `Backspace` leads: a back trail before its title, e.g. `‹ Pods api-7f9c… › Deployments api › Pods`. Each step names the page and the resource that was selected there; the most recent is closest to the title. Clicking a step goes straight back to it (`‹` goes back one), older steps collapse into `…`, and hovering shows the whole trail. Drill-in, `:kind`, a Namespace Scope change, the Problems and Timeline views and the port-forward list all add to the trail; nothing shows on a fresh Tab. Going back to a step restores everything it showed, Namespace Scope included; a step whose scope differs from the page after it names it, e.g. `Pods · payments`.
**US-5.7** Health is shown as a coloured dot and a short status: ● ok, ◐ progressing, ▲ warning, ✖ error, ○ unknown. Rows update live, briefly highlighting what changed.
**US-5.8** Layouts are fully customisable: see §16.
**US-5.9** `Shift+H` (`Alt+H` while typing, or "history" in the Command Bar) opens the page history in a side panel: every page I have shown in a Primary Pane, across Tabs and Contexts, most recent first. A page is a kind in a Context and Namespace Scope; each entry shows the resource I had selected, the filter I had typed, the namespaces, the Context when it is not the Tab's, and how long ago. Revisiting a page moves it to the top and keeps its latest filter and selected row. I type to search (every word must match the page, namespace, filter, resource name or Context), `Enter` reopens the page in the current Tab with that filter and row (`Esc` then goes back), `Alt+Enter` opens it in a new Tab, and a page from another Context always opens in a new Tab. The cursor starts on the previous page, so `Shift+H` `Enter` jumps back one page even across Tabs. `Shift+Del` forgets an entry. The history is kept across restarts (the last 200 pages).
**US-5.12 Bookmarks**: `Shift+B` (`Alt+B` while typing, or "bookmarks" in the Command Bar) lists my bookmarks, last used first, to see the resources matching a name across kinds without typing the filter again.
- **Save this filter** keeps the Primary Pane's filter alone. **Save this page** keeps its kind and namespaces too. With a new filter typed, the cursor starts on the first, so `Shift+B` `Enter` saves it; otherwise it starts on the last used bookmark, so the same keys apply it.
- A filter bookmark applies to the kind shown. While the Primary Pane's filter is a bookmarked one, changing kind (`:svc`, the Command Bar) keeps it, until I clear or change it. The Problems, Timeline and port-forward views never inherit it, so it can't hide a problem. A drill-in doesn't either.
- A page bookmark opens its kind, namespaces and filter in the current Tab (`Esc` goes back).
- Bookmarks name no Context: they work in every Tab. I type to search them, `Shift+Del` removes one, and they are kept across restarts (the last 100 used).

**US-5.10 Preview panes in the dock**: `y`, `d`, `x` and the logs of one pod (`l`) open a **preview** pane: its title is in italics, and the next one of the same type replaces it in place. Browsing with `y`, `Esc`, `j`, `y` therefore keeps one YAML pane instead of piling them up. The pin button on its tab, `Shift+P` in the dock or a double-click on the tab pins the pane, and the next preview then opens beside it. Edits, shells, command output and the logs of a Selection are always pinned.
**US-5.11 Policies of a route**: selecting an HTTPRoute, a GRPCRoute or a TLSRoute lists the policies that affect it, live: those of Envoy Gateway (SecurityPolicy, BackendTrafficPolicy, ClientTrafficPolicy, EnvoyExtensionPolicy) and BackendTLSPolicy.
- The **Via** column says why each one is there: `this httproute` (with the rule, if it targets one), `gateway/public` for one inherited from its Gateway (with the listener), `service/api` for one on a backend. A policy that applies for several reasons is one row that names them all.
- The status is the one the policy's controller reports: Accepted, Overridden, Conflicted, Invalid… KETUI doesn't work out which policy wins.
- **Backends** lists where the route sends requests, and **Gateways** (to add in Edit Layout) what it is attached to.
- The usual keys work on these rows (`y`, `d`, `e`, `Enter`…).
- A policy kind the cluster doesn't have is skipped. One I'm not allowed to list, or a backend that doesn't exist, is said above the rows, so an empty list means there is no policy. One exception: a policy that selects its targets by label from another namespace (`targetSelectors[].namespaces`) is not found.

**US-5.12 HPA status**: the HPA table says at a glance how each one is doing.
- **Metrics** shows `current/target` for each metric (`45%/80%, 120/30`), with `?` when there is no value. Names can be long, so they show on hover, one metric per line (`cpu 45%/80%`). Filters (`metrics:cpu`) and the Markdown copy have them too.
- **Replicas** is the current count, or `4 → 6` while the HPA wants another one, next to **Min** and **Max**.
- **Status**: OK, Scaling up, Scaling down, At max (it wants more replicas than its maximum), Disabled (its target is scaled to 0), or the HPA's own reason when it can't scale or read its metrics.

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
| `b` | Debug container (US-9.3) | pods, nodes |
| `s` | Scale | deployments, statefulsets, replicasets |
| `r` | Rollout restart | deployments, statefulsets, daemonsets |
| `Shift+R` | Rollout history / roll back (US-7.15) | deployments, statefulsets, daemonsets |
| `Shift+F` | Port-forward (§17) | pods, services, deployments, statefulsets, daemonsets, replicasets |
| `x` | View decoded Secret (US-7.10) | secrets |
| `u` | Cordon / uncordon (US-7.9) | nodes |
| `Shift+D` | Drain (US-7.9) | nodes |
| `t` | Run now: create a Job (US-7.11) | cronjobs |
| `u` | Suspend / resume (US-7.11) | cronjobs |
| `Ctrl+D` | Delete | all |
| `g` | Toggle the Graph Pane for the selection | all |
| `c` | Copy name (`Shift+C`: copy the `kubectl` reference) | all |
| `Shift+M` | Copy the view as Markdown (US-7.14) | all |
| `.` | Run a custom command (US-7.8), e.g. `flux reconcile` | kinds with a command |
| `?` | Help overlay | — |

**US-7.15 Rollout history and roll back**: `Shift+R` on a Deployment, StatefulSet or DaemonSet lists its revisions, newest first. Each shows its number, images, change cause, age, and which one runs now.
- The revision before the current one is picked first, like `kubectl rollout undo`. The list has the focus: `↑/↓` pick another (also from the type-the-name box), and `↵` rolls back to it, with the usual protection rules.
- In a read-only Context the history still opens, but rolling back is disabled.
- A rollback rolls out that revision's pod template again: progress shows in the row status. When the workload already runs that template, nothing changes, and a toast says so.

**US-7.14 Copy the view as Markdown**: `Shift+M` (or "Copy view as Markdown" in the Command Bar) copies the focused table for a write-up or an incident report. It copies:
- one caption line, not a heading, so it doesn't add a section to the write-up: `**<view>** · <Context(s)> · <date> <time> UTC±hh:mm`, then the Namespace Scope, the filter and the Selection when set (`· namespace payments · filter \`api\` · 2 of 7 selected`);
- the table as shown: the same columns, rows in view order, and ages relative to the copy time.

With rows marked, only the marked rows are copied.

**US-7.1 Edit**: `e` opens the YAML in an editor Pane. `Ctrl+S` applies it.
- If the resource changed in the cluster since I opened it, I get a **conflict** message showing what changed. I can re-open it on top of the latest version, keeping my edits as a diff, or discard them.
- Schema errors are underlined before I apply.
- KETUI asks before I lose an unsaved edit: closing its Pane or its Tab, switching the Tab's Context, reloading it or leaving the page.

**US-7.2 Delete**: a confirmation dialog shows what will be deleted. `Enter` confirms in a normal Context.
**US-7.3 Scale**: a small input pre-filled with the current number of replicas. `Enter` applies.
**US-7.4 Restart**: confirmation, then progress shows in the row's status.
**US-7.5** Results show as toasts (success or error text from the cluster). Permission errors ("forbidden") are shown as they are, never swallowed.
**US-7.10 Secret decode**: I can read a Secret's values without piping them through `base64 -d`.
- `x` on a Secret opens its YAML view with `data` decoded. In a Secret's YAML view, `x` (or the **Decode** button) switches between decoded and as stored (base64).
- Text values show as plain strings, multi-line ones (certificates, config files) as block scalars. A binary value shows as `<binary, N bytes>`, and a value that isn't valid base64 shows as stored, with a comment.
- Above the YAML, one chip per key copies its decoded value (a binary value is copied as base64). `Shift+Y` copies the decoded YAML.
- Decoding happens in the browser on the YAML already fetched; the view stays read-only and nothing is written to the cluster. Only the "decoded" choice is remembered with the pane, never the values. The view stays live (US-7.7).

**US-7.11 CronJobs**: I can run a CronJob now, and suspend or resume it, without `kubectl create job --from`.
- `t` creates a Job from the CronJob's template, like `kubectl create job --from=cronjob/<name>`, named `<cronjob>-manual-xxxxx`. There is no dialog: nothing is overwritten. It works on a suspended CronJob too. The toast names the Job, and its **Logs** button follows the Job's pods in the dock as they start.
- `u` suspends a CronJob and resumes a suspended one, with no dialog. The toast offers **Undo**. Running Jobs are not stopped.
- In a Protected Context both ask me to type the CronJob's name; in a read-only one they are hidden.

**US-7.12 Field docs**: while reading or editing YAML, I can see what a field means without leaving KETUI, like `kubectl explain`.
- `Shift+K` (or the **Docs** button) in a YAML or edit pane opens a side panel that follows the cursor. It shows the field's path, its type in `kubectl explain` style (`<string>`, `<[]Object>`, `<map[string]string>`, `<IntOrString>`), whether it is required, its description (links open in a new browser tab), its allowed values and its default.
- For an object or a list of objects it lists the sub-fields with their types and a one-line summary. Clicking one, or a part of the path, browses the docs; moving the cursor follows it again.
- A field that the kind doesn't have is flagged ("`replicaz` is not a field of spec"). The matching `kubectl explain` line can be copied.
- The docs come from the cluster's own OpenAPI schema (the one used for validation), so custom resources with a structural schema get docs too. Whether the panel is open is remembered with the pane.

**US-7.13 Open a served URL**: `o` on an Ingress or an HTTPRoute (Gateway API) opens the URL it serves in my browser. In the desktop app, that's the system browser. It's also in the Command Bar as "Open URL".
- With several URLs (several hosts, paths or listeners), a picker opens. Typing filters the list, and `↵` opens the chosen one.
- Wildcard hosts (`*.example.com`) can't be opened and are left out. A regex path (`/api(/|$)(.*)`) opens `/`.
- With nothing to open, a toast says why.
- **Ingress**: each rule host and path gives one URL. It is `https` when a TLS entry covers the host (a TLS entry without hosts covers all of them), else `http`. A rule without a host, or a lone default backend, is reached through the load balancer's address.
- **HTTPRoute**: the scheme and port come from the listeners of its parent Gateways (`sectionName` and `port` pick listeners; only HTTP and HTTPS ones count; a port other than 80/443 shows in the URL). Each route hostname a listener accepts (exactly, or under the listener's `*.` wildcard) gives one URL per path match. A route without hostnames is reached through the listener's hostname, or through the Gateway's address when the listener has none. A Gateway KETUI can't read (missing or not allowed) gives no URL.

**US-7.9 Node maintenance**: KETUI cordons, uncordons and drains Nodes itself, using the same code as `kubectl drain`. No `kubectl` binary is needed.
- `u` cordons a schedulable Node and uncordons a cordoned one, with no dialog (the toast offers **Undo**). The Node's status shows `SchedulingDisabled`.
- `Shift+D` opens the drain dialog. A drain:
  1. cordons the Node;
  2. evicts its pods through the Eviction API, so PodDisruptionBudgets are respected and a blocked eviction is retried until the timeout;
  3. waits until the pods are gone.

  DaemonSet-managed and mirror pods stay (`--ignore-daemonsets`).
- Drain options:
  - **Delete emptyDir data**: without it, pods using emptyDir volumes block the drain.
  - **Force**: without it, pods without a controller block the drain.
  - **Grace period**: empty means each pod's own.
  - **Timeout**: 5 min by default.

  A blocked drain evicts nothing and says which pods block it. The Node stays cordoned.
- The progress streams into a dock pane like a custom command's output (`drain <node> --ignore-daemonsets …`, each evicted pod, `node/x drained`). In that pane:
  - `x` stops waiting: evictions already sent stay, and the Node stays cordoned;
  - `r` opens the dialog again.

  A toast reports the result.
- On a Selection of Nodes:
  - `u` cordons them all in one dialog, or uncordons them if they all are cordoned;
  - `Shift+D` drains them **one at a time**, with a summary toast at the end.
- They are mutations, so a Protected Context asks for the Node's name, or the `drain N` / `cordon N` phrase. A read-only Context hides them.

**US-7.8 Custom commands**: I can run local programs (the `flux` CLI, `kubectl`, my own scripts) on the selected resource.
- `.` opens the **run menu** for the cursor row, or for the Selection when rows are marked. It lists the commands that apply to the kind, each with its key and a preview of its command line. Pressing a command's key runs it (`. r` reconciles a Flux Kustomization), and so does `↵`. The menu says so when no command applies, and names the file to add one to.
- The commands for the selection are also in the Command Bar (e.g. "Reconcile apps") and in the `?` help. The status bar shows `. run (3)` when some apply.
- **Built in** (shown only when `flux` is installed where the Backend runs):
  - On Flux Kustomizations, HelmReleases, sources (Git, Helm, OCI, Bucket, HelmChart) and image automation (ImageRepository, ImageUpdateAutomation):
    - `flux reconcile` (`r`), `suspend` (`s`) and `resume` (`u`);
    - read-only, with no confirmation: Flux `events` (`e`) and the controller logs about the object (`l`).
  - On Kustomizations: `flux tree` (`t`), the resources it manages.
  - On HelmReleases: reconcile with `--force` (`f`, force the upgrade) and with `--reset` (`x`, clear the failure count).
  - On every kind: `flux trace` (`m`), which Kustomization or HelmRelease manages this resource, up to its Git source.
- **My own commands** go in `~/.config/ketui/commands.yaml` (format: technical-specs §7.2). That file also changes or disables the built-in ones. When one of my commands uses the same key as a built-in one on a kind, mine keeps the key. It reloads live, and an invalid file shows an error toast and keeps the previous commands. A command whose program is missing stays listed but greyed out, with the reason.
- The output streams into a **dock pane** (`run`): the command line, stdout and stderr (stderr in red), then the exit code and duration. In that pane, `x` stops the command, `r` runs it again on the same resources (in the same pane), and `Y` copies the output. Closing the pane stops a command that is still running. Commands with `output: toast` run without a pane.
- A toast reports success (with the last output line) or failure (exit code or error). On a Selection, the command runs once per resource, at most 4 at a time, and one summary toast follows (`Reconcile 3 · 1 failed (…)`).
- **Safety:**
  - Commands are *mutating* unless commands.yaml says `mutating: false`.
  - Mutating commands are hidden in read-only Contexts.
  - In a Protected Context, a mutating command asks me to type the resource's name, or `<label> N` for a Selection, like other mutations.
  - A command with `confirm: true` always asks first.
  - The confirmation shows the command line.
- KETUI never runs a shell: the resource's name is always passed as one literal argument.
- A command runs on the Backend's machine, with the Backend's environment and `PATH`, in my home directory. It stops after its timeout (5 min by default).

**US-7.7** The YAML and describe views stay live: when the resource changes in the cluster, they refresh within about a second, keeping my scroll position, folds and an open search. The revision next to the title flashes "updated". If the resource is deleted, the view keeps its last content, marked "deleted · last known state". `R` still forces a refresh.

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
| `Shift+M` | Copy the marked rows as a Markdown table (US-7.14) |

`y`, `d`, `e`, `g` and Shell (`s` on a pod when nothing marked is scalable) stay single-target and use the cursor row. With nothing marked, every action applies to the cursor row as before.
**US-7.6.5** Requests run in the Frontend, at most 4 at a time, with a progress bar. One failure never stops the rest. A summary toast follows, e.g. `Deleted 5 · 1 failed (forbidden: …)`, with a **Details** action listing each failure. If anything failed, the dialog stays open with the result per item.
**US-7.6.6** In a Protected Context I type the action and the count, e.g. `delete 5` (the dialog shows exactly what to type), instead of one name. Each request is then sent with that resource's own name as its confirmation, so the Backend's rule is unchanged. In a read-only Context, bulk mutations show the read-only toast.
**US-7.6.7** A Selection can span Contexts (fleet Tab, US-3.5). Each request goes to its resource's own Context. The dialog header counts resources per Context, and each row names its Context.
- If some marked resources are in a Protected Context, I type the phrase with the protected count, e.g. `delete 3 (2 protected)`. If all are, it is just `delete 3`.
- Resources in read-only Contexts are dropped before the dialog, with a toast (`Skipped 2 resources in read-only Contexts`). If all of them are read-only, I get the read-only toast.
- Custom commands (US-7.8) follow the same rules, and each run gets its own `{{.Context}}`.

---

## 8. Logs

**US-8.1** `l` opens a Logs Pane for the selected pod, following by default and showing the last 500 lines. On a pod with several containers, it opens the one in trouble: crashing or failing first, then one that is not ready after restarts. Otherwise it opens the default container.
**US-8.2** Inside the Logs Pane:
- `f` toggles follow
- `w` toggles wrap
- `t` toggles timestamps
- `/` searches and highlights. `↵` jumps to the next match and returns to the lines, keeping the search, so `n`/`N` move between matches. `Esc` in the box also returns to the lines; `Esc` again clears the search.
- `Shift+F` shows only the lines that match the search (filter mode). Copy and download then take only those lines.
- `s` changes the time range: the last 500 lines, the last 5 minutes, hour or 24 hours, or everything. Each range keeps its newest 50,000 lines.
- `p` switches to the previous container instance
- `c` chooses the container (or "all containers", with each line prefixed by its container)

**US-8.3** For a workload, `l` asks which pod, or "all pods", in which case lines are interleaved and prefixed by pod name.
**US-8.4** Lines with ANSI colours are rendered in colour. Scrolling up pauses follow automatically, and `G` resumes it.
**US-8.5** Logs of a **Selection** (US-7.6.4) interleave every marked pod and every pod of every marked workload in one Logs Pane. A pod reached twice is streamed once; a resource that fails (e.g. gone) shows as an inline notice while the others keep streaming.
**US-8.6** Following the logs of a workload (or of a Selection containing one), new pods join the stream as they are created, e.g. during a rollout or after a pod is replaced, and deleted pods are reported. A container that restarts is picked up again without repeating lines. These changes show as inline `info` lines ("new pod api-7f9c-x2kq: following it", "api-7f9c-abcd/main restarted", "pod api-7f9c-abcd deleted"). A workload with no pods yet waits for some instead of failing.
**US-8.7** When the container shown has restarted, a bar says so (`api restarted 4×: the last crash is in the previous instance's logs`), and `p` or its **Show** button opens the previous instance.

---

## 9. Shell (exec)

**US-9.1** `s` on a pod opens a terminal Pane (xterm.js) running a shell in the first container: `bash` if it exists, otherwise `sh`. `Shift+S` lets me choose the container and the command first.
**US-9.2** The terminal supports resizing, copy/paste and colours. Closing the Pane ends the session. If the pod dies, the terminal shows "session ended" and stays open for scrollback.
**US-9.3 Debug container**: I can get a shell with my own tools next to a pod, or on a Node, without `kubectl debug`, even when the image has no shell (distroless).
- `b` on a Pod or a Node opens the Debug dialog. I pick the image (`busybox:1.37`, `nicolaka/netshoot`, `alpine:3`, `ubuntu:24.04`, or any other); the last one used is preselected.
- On a **Pod**, KETUI adds an ephemeral container `debugger-xxxxx` that sees the processes of the container I choose (the first one by default, or none), like `kubectl debug -it <pod> --image=… --target=…`. The pod is not restarted. Ephemeral containers cannot be removed: the dialog says so, and the container stops when I exit its shell.
- On a **Node**, KETUI creates a pod `node-debugger-<node>-xxxxx` on that Node, with the host's processes, network and IPC, and the host's filesystem at `/host`, like `kubectl debug node/<node>`. I choose its namespace (the Tab's, if it has one, else `default`) and whether it runs privileged. It is a **throwaway** pod: KETUI deletes it when the session ends, however it ends (I exit the shell, close the Pane, or the browser goes away), and also if it fails to start.
- While the container starts (pulling the image can take a while), a toast says so. Then a terminal Pane attaches to it; its header reads `debug pod/…` or `debug node/…`, with the image, and "throwaway pod" for a Node. A container that cannot start (image pull error, not schedulable…) shows the reason in an error toast, and no Pane opens.
- In a Protected Context I type the Pod's or Node's name; in a read-only one the action is hidden. Only pods KETUI created for a Node debug session are ever deleted.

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

**US-12.1** Contexts whose names contain `prod` are Protected by default. I can change that pattern, and toggle protection on any Context, in the settings (§19) or with `:protect` / `:unprotect`. In a fleet Tab, these are offered for each Context, the home one first.
**US-12.2** In a Protected Context, delete, scale, edit-apply, restart, exec and port-forward ask me to **type the resource's name** to confirm.
**US-12.3** Any Context can be made **read-only**, whatever its name; until I undo it, it counts as Protected too. Mutating actions are then hidden and shortcuts show a "read-only Context" toast.
**US-12.4** Protected Tabs show ⛔ in the tab bar and the status bar is red, or in the Context's own accent colour if I gave it one (US-19.3). The red shield always stays.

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
| `?` | Help overlay: the shortcuts for the current focus; its footer shows the KETUI version (and the Backend's when it differs) |
| `!` | Problems view (again: back) (§15) |
| `Shift+T` | Timeline view (again: back) (§18) |
| `Shift+H` / `Alt+H` | Page history: search and reopen a page (US-5.9) |
| `:pf` | Port-forward list (§17) |
| `Ctrl+,` / `⌘,` | Settings |
| `:diag` | Diagnostics: ongoing tasks and Backend logs (§20) |
| `Alt+T` / `Alt+W` | New / close Tab |
| `Alt+D` | Duplicate Tab |
| `Alt+1…9`, `Alt+←/→` | Switch Tab |
| `n` | Namespace picker |
| `Shift+B` / `Alt+B` | Bookmarks (US-5.12); `Alt+B` also while typing |
| `Tab` / `Shift+Tab` | Focus next / previous Pane |
| `Shift+P` | Pin the dock's preview pane (US-5.10) |
| `z` / `Shift+Z` | Dock (logs, shells, YAML…): minimise to its tab strip, its panes still open and running, and back / maximise over the Tab and back. A click on the minimised strip restores it; opening a pane does too. In the Timeline `z` is its time window. |
| `↑↓` / `j k` | Move selection |
| `Enter` | Drill in |
| `Esc` / `Backspace` | Back / close overlay / clear filter (`Esc` clears the Selection first) |
| `Enter` / `i` in a YAML or edit pane | Focus the editor; inside it every key goes to the editor, and `Esc` leaves it without leaving the pane (a second `Esc` goes back to the Primary Pane). An open find/suggest widget takes the first `Esc`. The pane toolbar shows which mode you are in. |
| `↑` `↓` / `j` `k`, `PgUp` `PgDn` / `Space`, `Home` `End` / `g` `G`, `←` `→` / `h` `l` in a YAML or edit pane | Scroll the file without entering the editor (by line, by page, to either end, sideways). |
| `Space` / `Shift+↑↓` / `Ctrl+A` | Mark row / extend range / mark all filtered rows (§7.6) |
| `/` | Filter the Pane |
| `y d e l s r g c` | Actions (see §7) |
| `.` | Run a custom command on the selection, e.g. `. r` = `flux reconcile` (US-7.8) |
| `Shift+F` | Port-forward the selected pod, service or workload (§17) |
| `u` / `Shift+D` | Cordon or uncordon / drain the selected Node(s) (US-7.9) |
| `t` / `u` | Run now / suspend or resume the selected CronJob (US-7.11) |
| `b` | Debug container on the selected Pod or Node (US-9.3) |
| `o` | Open the URL the selected Ingress or HTTPRoute serves (US-7.13) |
| `Shift+K` in a YAML or edit pane | Field docs for the field under the cursor, like `kubectl explain` (US-7.12) |
| `x` | Secret: view decoded; in its YAML view, switch decoded / base64 (US-7.10) |
| `Ctrl+D` | Delete (in the port-forward list: stop) |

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

---

## 17. Port-forward

A **Port-forward** makes a pod's port reachable on my machine, like `kubectl port-forward`, without leaving KETUI.

**US-17.1** `Shift+F` on a Pod, a Service or a workload (Deployment, StatefulSet, DaemonSet, ReplicaSet) opens the Port-forward dialog. It is also in the Command Bar ("Port-forward (selection)") and listed in the `?` help and the status-bar hints.
- The dialog lists the target's ports: a pod's or workload's container ports, or a Service's ports with the pod port each one leads to (`80 → 8080`). The first TCP port is pre-selected; `↑↓` or `Alt+1…9` picks another. Other protocols are shown but can't be chosen.
- The local port defaults to the same number, or that number + 8000 below 1024 (`80 → 8080`), or the next free one if another port-forward already uses it. `0` means "any free port".
- When the target declares no port, I type a port number or name.
- `Enter` starts it. A toast shows the address, with an **Open** action.

**US-17.2** A port-forward listens on `127.0.0.1` only, and forwards TCP only.

**US-17.3** Port-forwards belong to the Backend, not to the browser tab: they keep running when I reload or close the tab, and end when the Backend stops. While one runs, the Backend doesn't shut down for idleness.

**US-17.4** Through a Service or a workload, KETUI picks a ready pod (for a Service: one matching its selector, with the service port mapped to its target port, named target ports included). If that pod goes away or the connection drops, it reconnects to another ready pod by itself (state `reconnecting`, retrying with backoff up to ~10s). The local port stays the same.
A port-forward to a Pod ends as `failed` with the reason when the pod goes away; it stays in the list until I stop it.

**US-17.5** In a Protected Context I type the target's name in the dialog to start a port-forward. In a read-only Context, `Shift+F` shows the read-only toast. Without the RBAC permission (`create pods/portforward`) the dialog doesn't open and a toast says why.

**US-17.6** `:pf` (or `:portforwards`, or "port-forwards" in the Command Bar) opens the port-forward list in the current Tab, in place of the Primary Pane, like the Problems view: `Esc` goes back. It lists the port-forwards of every Context (local ports are shared by all of them), oldest first, with: state, Context (when there are several), target (kind/name), pod, ports `local → remote`, address (a link that opens `http://127.0.0.1:<port>` in a new browser tab), age, and the error or the traffic so far.

| Key | In the port-forward list |
|---|---|
| `Enter` / `o` | Open the URL in a new browser tab (double-click too) |
| `c` | Copy the address (`127.0.0.1:8080`) |
| `Ctrl+D` | Stop (on a Selection: stop every marked port-forward) |
| `t` | Go to the target resource |
| `Space` / `Ctrl+A` / `Esc` | Mark / mark all / clear the Selection |
| `/` | Filter |

Stopping needs no confirmation, also in a Protected or read-only Context: it changes nothing in the cluster.

**US-17.7** The status bar shows a badge with the number of running port-forwards (and failed ones in red). It is hidden when there are none; a click opens the list.

---

## 18. Timeline view

The question during an incident: **what happened, and in what order?** The Timeline view puts the events of the Tab's scope on a time axis, one lane per resource, so cause and effect line up: a node going `NotReady`, pods evicted, then `FailedScheduling`, then `BackOff`.

**US-18.1** `Shift+T` opens the Timeline view in the current Tab, as do `:timeline` / `:tl` (or "timeline") in the Command Bar. Like the Problems view, it takes the place of the Primary Pane and is part of the drill-in history: `Esc` / `Backspace` (or `Shift+T` again) goes back. A Tab left on the Timeline reopens on it.

**US-18.2** It covers the events the API server still keeps: one hour by default (`--event-ttl`). The window is the last hour by default; `z` (or the toolbar) narrows it to 30 or 15 minutes and back. The axis is labelled with clock times and ends at "now"; it moves forward by itself.

**US-18.3** Each lane is one resource (kind, namespace when the scope has several, name, and a `▲n` count of its warning events), most recently active first. Its events sit on the axis: a dot at the last occurrence, amber for warnings and grey for normal events, plus a bar back to the first occurrence for a repeated event (`BackOff` ×240 shows as one long bar). Hovering an event shows its type, reason, count, times and message. In a fleet Tab every member's events are shown, and each lane names its Context.

**US-18.4** `w` (or the toolbar) shows warnings only. `/` filters by resource name (fuzzy), or by words that must all match the namespace, kind, name, reason or message. The toolbar counts the events, resources and warnings shown.

**US-18.5** Selecting a lane drives the Linked Panes with that resource's Layout, as in the Problems view (a pod shows its containers and events…). Under the lanes, the selected resource's events are listed in full, newest first, with their time, reason, count and first occurrence. `Enter` (or a double-click) jumps to the resource; `Esc` comes back to the Timeline.

**US-18.6** With no events in the window, the view says so calmly, and reminds that the API server only keeps about an hour of events. Forbidden, expired credentials and unreachable clusters are shown as in any Pane (§13).

Later: keep events in the Backend beyond the API server's retention, mark rollouts on the axis, export the window for a post-mortem.

---

## 19. Settings

**US-19.1** The gear in the tab bar, `Ctrl+,` (`⌘,`) or `:settings` opens the settings: a menu of sections on the left, the chosen section on the right. A change applies at once, in every window, and is kept in `config.yaml`.

**US-19.2 Contexts: protection.** Each Context has two checkboxes:
- **Confirm changes**: it is Protected (§12). While the Context is read-only, it is checked and can't be changed.
- **Read-only**: nothing can be changed in it. Unchecking it gives back the protection it had before.

Above the list, I can edit the pattern that protects Contexts by name (a regular expression, `prod` by default). Empty means none. An invalid one is refused with the reason. A Context whose own **Confirm changes** box I set no longer follows the pattern.

If I break `config.yaml` by hand, an error toast and the settings say why. Until I fix it, KETUI keeps the last valid settings (or the defaults, if it started with the broken file) and refuses to change them, so my file is never overwritten.

**US-19.3 Contexts: accent.** I pick one of eight colours for a Context, or the default.
- With a Tab of that Context active, the whole app takes the colour: focused Pane, selected row, buttons, status bar.
- The Context's name has its colour in the tab bar, the Context picker, the Context column and the fleet strip. The active Tab stands out with a thick bar across its full width and a tinted background; the others keep a short mark in their colour.
- A fleet Tab takes a colour only when all its Contexts have the same one.
- Dialogs that change a resource still show a Protected Context in red.
- The accent doesn't change the protection.

---

## 20. Diagnostics

When a view is slow: **what is KETUI waiting for?**

**US-20.1** `:diag` (or "diagnostics" in the Command Bar) opens the diagnostics under the Tabs, and closes them. They cover every Context, and stay open when I change Tab or Context.

**US-20.2** The left side lists the **ongoing tasks**, longest running first, with their Context and how long they have run:
- the first load of a kind (`Fetch pods`), and that of the list of kinds, CRDs included;
- each request to a cluster (`GET /api/v1/pods`);
- how many requests wait for their turn, because KETUI limits its request rate.

A task turns amber after 5 seconds and red after 20. One that fails and tries again shows its last error.

**US-20.3** Below them are the last finished tasks, with their result, duration and error. Requests are listed there only if they failed or took more than a second.

**US-20.4** The status bar shows a badge with the number of slow tasks (`2 slow tasks`), red when one has run for more than 20 seconds. It is hidden when there are none; a click opens the diagnostics.

**US-20.5** The right side shows the **Backend logs** as they come, and follows them while scrolled to the end. A filter keeps the lines with every word I type, a toggle keeps only warnings and errors, and a button copies the lines left. It has the last 2000 lines since the Backend started; `~/.cache/ketui/backend.log` has them all.
