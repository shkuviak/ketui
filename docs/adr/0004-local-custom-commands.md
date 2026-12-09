# 4. Run custom commands in the Backend, defined only on disk

Date: 2026-12-09
Status: Accepted

## Context

Users want to run their own CLIs on the selected resource, for example `flux reconcile`, `suspend` and `resume` on a Flux Kustomization, much as k9s plugins do. The browser cannot start processes, so something on the user's machine has to. The Backend is the only candidate: it already runs as the user, next to their kubeconfig and tools (ADR 0001).

Starting processes is the most sensitive thing KETUI does. The API is reachable from a browser tab on `127.0.0.1`, behind the session token and the Host and Origin checks (technical-specs §4.1). An endpoint that accepted a command line would turn any leak of that token, or any XSS in the Frontend, into arbitrary code execution as the user.

## Decision

- Commands are defined only in files the user owns: the built-in presets and `~/.config/ketui/commands.yaml`. `RunCommand` takes a command id and a resource. It never takes a program, arguments or environment.
- No shell is involved. Each argument is a Go `text/template` rendered on its own, with values from the resource (name, namespace, Context, kind…). A resource name such as `x; rm -rf ~` stays one literal argument.
- Commands are mutating by default, so the Protected and read-only Context rules apply to them as to any mutation. A file entry can opt out with `mutating: false`.
- The program runs on the Backend's machine with the Backend's environment, in the home directory and its own process group, with a timeout. Output streams back over the RPC stream, and cancelling the stream stops the program.
- The `flux` presets are built in and listed only when `flux` is on the Backend's PATH.

## Consequences

- An attacker who can call the API can only run commands the user has defined, on resources of their choice, within the protection rules. Writing `commands.yaml` already requires running code as the user.
- `{{.Name}}` and the other values still reach the program as arguments. Commands must not pass them to `sh -c` themselves; the docs say so through the "no shell" rule.
- Commands need the tool installed where the Backend runs. Over SSH (`--no-open`), that is the remote host, not the laptop showing the UI.
- The Backend inherits the environment of the shell that first launched it. A tool added to the PATH later is found only after the Backend restarts.
- Interactive programs (stdin, TTY) are out of scope. They would need the exec WebSocket's terminal path.
