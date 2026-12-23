# Contract cases

Cases that both the Backend (Go) and the web mock transport (`web/src/api/mock`) must pass, so
the mock the Frontend's tests run against follows the Backend's rules.

- `pod-status.json`: a pod's main containers and phase → the Summary's status and health
  (`internal/kube/summary_pod.go`, `web/src/api/mock/summary.ts`). A container `state` is
  `running`, `waiting:<reason>` or `terminated:<reason>`.
- `hpa.json`: an HPA's spec and status → its columns and health (`internal/kube/summary_hpa.go`,
  `web/src/api/mock/summary.ts`).
- `capabilities.json`: what KETUI can do with each kind (`internal/kube/capabilities.go`,
  `web/src/api/mock/kinds.ts`, which reads this file). Scale is listed for kinds with a scale
  subresource; kinds not listed have no capability.
- `columns.json`: the Column keys of each typed kind, in order (`internal/kube/columns.go`,
  `web/src/api/mock/kinds.ts`): what Layouts, column filters and sorts name. Regenerate it from
  the Backend with `go test ./internal/kube -run TestContractColumns -update-contract`.

Run by `internal/kube/contract_cases_test.go` and `web/src/api/mock/contract.test.ts`.
