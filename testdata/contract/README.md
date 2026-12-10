# Contract cases

Cases that both the Backend (Go) and the web mock transport (`web/src/api/mock`) must pass, so
the mock the Frontend's tests run against follows the Backend's rules.

- `pod-status.json`: a pod's main containers and phase → the Summary's status and health
  (`internal/kube/summary_pod.go`, `web/src/api/mock/summary.ts`). A container `state` is
  `running`, `waiting:<reason>` or `terminated:<reason>`.
- `capabilities.json`: what KETUI can do with each kind (`internal/kube/capabilities.go`,
  `web/src/api/mock/kinds.ts`). Scale is listed for kinds with a scale subresource.

Run by `internal/kube/contract_cases_test.go` and `web/src/api/mock/contract.test.ts`.
