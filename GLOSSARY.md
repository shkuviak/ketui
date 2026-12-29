# Glossary

**Backend**
The single local process that talks to Kubernetes clusters on behalf of every Frontend. It keeps cluster state in memory, so views appear instantly.

**Frontend**
Any user-facing client of the Backend (for example the TUI, or a 3D view). A Frontend never talks to a cluster directly.

**Context**
One Kubernetes cluster-and-credentials target, as named in the user's kubeconfig.

**Protected Context**
A Context where every change (delete, scale, edit, restart, exec, port-forward) needs you to type the resource's name to confirm, and which is clearly marked wherever it appears. A Context can also be made read-only, which protects it too.

**Accent**
The colour the user gives a Context, from a fixed palette. The app takes the colour of the active Tab's Context. It says nothing about protection.

**Summary**
A compact description of one resource: its identity, status, owners and the key fields for its kind. A Frontend works with Summaries and asks for the full resource only when it needs it.

**Command** (custom command)
A local program (the `flux` CLI, `kubectl`, a script) that the Backend runs on one selected resource. It is defined in the built-in presets or in `commands.yaml`, never sent by the browser, and run without a shell. Its output shows in a dock pane.
_Avoid_: plugin, action (Actions are KETUI's own built-in operations: delete, scale, restart…).

**Capability**
Something KETUI can do with objects of a kind: logs, exec, debug, scale, restart, port-forward, node maintenance, run a CronJob, open a URL, decode a Secret. The Backend decides each kind's capabilities (scale follows the kind's `scale` subresource, so custom resources can have it) and sends them with the kind. A Frontend offers an action only when the kind has its capability.

**Generic Summary**
The Summary used for a kind with no dedicated Summary, such as a custom resource. It is built from the fields every resource shares and from the columns the kind's definition declares.

**Problem**
A resource that is unhealthy right now (a crashing pod, an unavailable workload, a pending claim, a not-ready node) or a recent warning event, with a severity and a short reason. The **Problems view** lists every Problem in a Tab's Namespace Scope, most severe first.

**Timeline**
The events of a Tab's Namespace Scope on a time axis, one lane per resource, over the last hour (what the API server keeps). It answers "what happened, and in what order?", where the Problems view answers "what is broken right now?".

**Port-forward**
A local port on `127.0.0.1` that leads to a port of a pod, started on a Pod, a Service or a workload. The Backend owns it: it outlives browser tabs, ends with the Backend, and through a Service or workload it moves to another ready pod when its pod goes away.

**Task**
Something the Backend does on a cluster and that a view may be waiting for: the first load of a kind, the discovery of the kinds, one request. The diagnostics list the ongoing ones and say which are slow.
_Avoid_: command (a program the user runs), job (a Kubernetes kind).

**Selection**
The rows marked for a bulk action in a Pane (several at once). The cursor row is always part of it when nothing else is marked.

**Tab**
A workspace bound to exactly one Context, inside the app. Comparing clusters means opening several Tabs. Tabs are restored when the app is relaunched.
_Avoid_: window, session.

**Namespace Scope**
The namespaces a Tab shows: one, several, or all. Panes inherit it and may override it. Relations still follow links to resources outside the scope, and those resources are shown as out-of-scope.

**Pane**
A region of a Tab that shows a set of resources or details about one resource.

**Primary Pane**
The Pane whose selection drives the rest of the Tab.

**Linked Pane**
A Pane whose content comes from the resource selected in the Pane it is linked to, through a Relation. Selection chains: selecting something in a Linked Pane drives the Panes linked after it.

**Graph Pane**
A Pane that draws a resource and its Relations as a live graph of connected resources, coloured by status.

**Relation**
A named way to get from one resource to related resources, e.g. _owned-by_, _events-of_, _selected-by-service_, _mounts-configmap_, _policies-affecting-route_. A Relation can say why each resource is in it (the Via of a policy).

**Layout**
A named arrangement of Panes for one resource kind: the Primary Pane and Linked Panes placed in nested splits, each Pane showing a Pane View. Layouts are defined per kind, and a Tab can temporarily tweak the one it is using.

**Layout Preset**
One of several named Layouts for the same kind (for example "overview" and "debug"). The first is the default; you can switch between them in a Tab.

**Pane View**
What a Pane shows: a relation table, logs, YAML, describe, graph, metrics or a terminal.

**Bookmark**
A filter the user saved, usable in any Context. A filter Bookmark applies to the kind shown and stays when the kind changes; a page Bookmark also opens its kind and Namespace Scope.
_Avoid_: favorite, saved view (a Layout is what arranges Panes).

**App Command**
Something the app does wherever you are (open the Problems or Timeline view, open a Tab, page history, help, theme…), reached by a global key, by the Command Bar, or both.
_Avoid_: Command (that's a custom command run on a resource), action (a built-in operation on a resource).

**Command Bar**
A fuzzy palette that searches over both commands and resources. It also accepts k9s-style `:kind` commands.
