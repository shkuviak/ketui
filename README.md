<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-dark.svg">
  <img src="docs/images/logo-light.svg" alt="ketui" width="440">
</picture>

**The Kubernetes Extended Terminal Interface: inspired by k9s, boosted for productivity.**

[![Go](https://img.shields.io/badge/Go-1.25-00ADD8?logo=go&logoColor=white)](go.mod)
[![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)](web/package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)](web/package.json)
[![Kubernetes](https://img.shields.io/badge/client--go-v0.35-326CE5?logo=kubernetes&logoColor=white)](go.mod)
[![Connect RPC](https://img.shields.io/badge/API-Connect%20RPC-6E56CF)](proto/ketui/v1)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue)](LICENSE)
[![Last commit](https://img.shields.io/github/last-commit/shkuviak/ketui)](https://github.com/shkuviak/ketui/commits/main)

[Features](#features) · [Quick start](#quick-start) · [Development](#development) · [License](#license)

</div>

KETUI is a keyboard-first Kubernetes UI. A single local Go backend keeps a warm watch cache of your clusters, and a fast web frontend shows it as linked panes, live graphs and a command palette.
It's built on one idea: **every second you spend looking for something is wasted.** Select a Deployment and its pods and events are already next to it. Jump anywhere with `Ctrl+K`. Every action is a single keystroke away.
The backend is frontend-agnostic: the web UI comes first, and a terminal UI or anything else can use the same API.

<p align="center"><img src="docs/images/ketui.png" alt="KETUI showing a Deployment, its pods and events, and a live relation graph" width="900"></p>

## Features

- **Linked panes**: select a resource and its related pods, events or volumes appear next to it. Selection chains from pane to pane.
- **Tabs per cluster**: each tab is bound to one Context and one namespace scope, and tabs come back as you left them.
- **Fleet tabs**: mark several Contexts with `Space` in the Context picker to see a kind across clusters in one table, with a Context column and each cluster's state. Bulk actions and custom commands then run on every marked resource, each in its own Context, with Protected and read-only rules applied per resource.
- **Graph view**: a live, health-coloured graph of how a resource connects to the rest of the cluster.
- **Command bar**: `Ctrl+K` fuzzy-searches kinds, resources, commands and Contexts. k9s-style `:pods payments` works too.
- **Bookmarks**: `Shift+B` saves the filter you typed. A bookmarked filter stays as you go from Pods to Services to ConfigMaps, and works in every cluster. You can also save it with its kind and namespaces.
- **Everything you do in k9s**: logs, shell, YAML view and edit (with conflict detection and `kubectl explain`-style field docs), describe, scale, restart, delete, decoded Secrets, node cordon / drain, CronJob run-now / suspend, and throwaway debug containers on pods and nodes, without needing `kubectl`.
- **Your own commands**: `.` runs local tools on the selected resource, such as `flux reconcile`, `suspend` and `resume` (built in when `flux` is installed), or anything you add to `~/.config/ketui/commands.yaml`. The output streams into a pane.
- **Safe by default**: Contexts whose names contain `prod` require typing the resource's name before any change. Change that pattern, or make any Context read-only, in the settings (`Ctrl+,`).
- **A colour per cluster**: give a Context an accent colour and the whole app takes it while you are there.
- **See what is slow**: `:diag` shows what the backend is waiting for in each cluster, and its logs.
- **Gentle on the API server**: one shared watch cache per cluster, client-side rate limits, and only the data you need.

## Quick start

**Requirements:** Go 1.25+, Node 20+, pnpm, and a kubeconfig.

```sh
git clone <this-repo> ketui && cd ketui
pnpm -C web install
make build
./bin/ketui
```

`ketui` starts the backend if it isn't running and opens the UI in your browser. The backend stays warm between launches and shuts itself down when idle.

**Kubeconfig**: like kubie, KETUI reads `~/.kube/config` plus every `*.yaml` / `*.yml` in `~/.kube` (and `configs/`, `kubie/`), or the `configs.include` globs of `~/.kube/kubie.yaml`, plus the files of `$KUBECONFIG`. Use `--kubeconfig FILE` for a single file, `--kubeconfig-dir DIR` for another directory, and `--restart` to restart a running backend with this shell's settings.

**Over SSH**: print the URL instead of opening a browser, then forward the port:

```sh
./bin/ketui --no-open            # prints http://127.0.0.1:7787/?code=… (works once, for 2 minutes)
ssh -L 7787:127.0.0.1:7787 host  # from your machine
```

**Desktop app** (Linux, macOS, Windows): the same UI in its own window, built with [Tauri](https://v2.tauri.app). It needs Rust and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) on top of the requirements above:

```sh
pnpm -C desktop install
task desktop:dev                 # run from source
task desktop:build               # installers in desktop/src-tauri/target/release/bundle
```

Linux packages without installing any toolchain, only Docker (`.deb`, `.rpm` and AppImage in `dist/desktop/`):

```sh
task desktop:docker
```

**Versions** come from git; nobody sets them by hand. A commit tagged `vX.Y.Z` builds as `X.Y.Z`. Later commits build as the next release's dev version, for example `0.2.0-dev.3+g1a2b3c4`. The next release follows the [Conventional Commits](https://www.conventionalcommits.org) since the last tag: `feat` bumps minor, `!` or `BREAKING CHANGE:` bumps major (minor before 1.0), and anything else bumps patch. `task version` shows both. `task release` tags the next release on a clean `main`; push the tag yourself.

The app bundles `ketui` and shares the running backend with the CLI. Arguments are passed on (`ketui-desktop --kubeconfig FILE`). `KETUI_URL=http://localhost:5173` points the window at `task dev`'s Vite server. See [ADR 0005](docs/adr/0005-desktop-shell-loads-the-backend-url.md).

**Try it without a cluster**, using the built-in mock with fake clusters, failures and live churn:

```sh
VITE_MOCK=1 pnpm -C web dev      # open http://localhost:5173
```

### First keys

| Key | Action |
|---|---|
| `Ctrl+K` or `:` | Command bar |
| `j` `k` / `Enter` / `Esc` | Move / drill in / go back |
| `Tab` | Next pane |
| `n` | Namespace picker |
| `Shift+B` | Bookmarks: apply or save a filter |
| `l` `s` `y` `e` `g` | Logs, shell, YAML, edit, graph |
| `.` | Run a command (`. r` = `flux reconcile`) |
| `Alt+T` | New tab on another Context |
| `Alt+D` | Duplicate the tab |
| `Ctrl+,` | Settings |
| `?` | All shortcuts |

### Custom commands

`.` on a resource opens the run menu. `flux reconcile` / `suspend` / `resume` are built in for Flux resources when `flux` is on the PATH. Add your own in `~/.config/ketui/commands.yaml` (it reloads live):

```yaml
commands:
  - id: kubectl-events
    label: Events
    key: v
    kinds: ["*"]                       # or Kustomization.kustomize.toolkit.fluxcd.io, Pod, Deployment.apps…
    command: kubectl
    args: [events, --for, "{{.Kind}}/{{.Name}}", -n, "{{.Namespace}}", --context, "{{.Context}}"]
    mutating: false                    # default true: confirmation in Protected Contexts, hidden when read-only
```

No shell is involved: each argument is rendered on its own. See [technical-specs §7.2](specs/technical-specs.md) for every option.

## Development

Common commands are in the [Taskfile](Taskfile.yml) (install [Task](https://taskfile.dev), then `task` lists them):

```sh
task dev       # backend on :7787 + Vite on :5173 with hot reload
task mock      # frontend only, against the in-browser mock backend (no cluster)
task test      # Go and web tests
task lint      # go vet, gofmt, buf lint, eslint, tsc
task check     # lint + test + build, as CI would
task gen       # regenerate the API from proto/ (needs buf)
task restart   # rebuild and replace the running backend
```

The Makefile still works (`make dev`, `make test`, `make gen`, `make build`).

| Where | What |
|---|---|
| [`specs/`](specs) | User and technical specs |
| [`GLOSSARY.md`](GLOSSARY.md) | Domain language: Tab, Pane, Relation, Summary… |
| [`docs/adr/`](docs/adr) | Architecture decisions |
| [`proto/`](proto) | The API contract |

## License

KETUI is licensed under the [GNU Affero General Public License v3.0 or later](LICENSE).
You may use, modify and share it, but any distributed or network-hosted version, modified or not, must make its complete source code available under the same license.
