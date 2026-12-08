import { describe, expect, it } from "vitest";
import { Code, ConnectError, createClient } from "@connectrpc/connect";
import { ResourceService } from "../../gen/ketui/v1/services_pb";
import { Health, type Problem } from "../../gen/ketui/v1/types_pb";
import { createMockTransport } from "./index";
import { computeProblems, memoryOf } from "./problems";
import { buildWorld } from "./seed";

const resources = createClient(ResourceService, createMockTransport());

async function first(context: string, namespaces: string[]): Promise<Problem[]> {
  const ac = new AbortController();
  try {
    for await (const res of resources.watchProblems({ context, namespaces }, { signal: ac.signal })) return res.problems;
  } finally {
    ac.abort();
  }
  return [];
}

const ms = (p: Problem) => Number(p.since?.seconds ?? 0n) * 1000;
const label = (p: Problem) => `${p.summary?.ref?.kind?.kind}/${p.summary?.ref?.name} ${p.reason}`;

describe("mock WatchProblems", () => {
  it("ranks errors first, then most recent, and collapses a crashing pod's events into its row", async () => {
    const ps = await first("staging", ["payments"]);
    expect(ps.length).toBeGreaterThan(2);
    const sev = ps.map((p) => p.severity);
    expect(sev.indexOf(Health.WARNING)).toBeGreaterThan(sev.lastIndexOf(Health.ERROR));
    for (let i = 1; i < ps.length; i++) {
      if (ps[i].severity === ps[i - 1].severity) expect(ms(ps[i])).toBeLessThanOrEqual(ms(ps[i - 1]));
    }
    const crash = ps.filter((p) => p.reason === "CrashLoopBackOff");
    expect(crash).toHaveLength(1);
    // Its BackOff events are counted in the row, not listed as their own rows.
    expect(ps.some((p) => p.reason === "BackOff" && p.summary?.ref?.uid === crash[0].summary?.ref?.uid)).toBe(false);
    expect(crash[0].count).toBeGreaterThan(1);
    // Every row carries the resource's Summary.
    expect(ps.every((p) => p.summary?.ref?.name)).toBe(true);
  });

  it("keeps cluster-scoped Nodes in any Namespace Scope", async () => {
    const ps = await first("staging", ["shared"]);
    expect(ps.map(label)).toContain("Node/staging-pool-a-9fqp MemoryPressure");
    expect(ps.every((p) => p.summary?.ref?.namespace === "" || p.summary?.ref?.namespace === "shared")).toBe(true);
  });

  it("fails like other streams on expired credentials", async () => {
    const err = await first("legacy-oidc", []).then(
      () => undefined,
      (e) => ConnectError.from(e).code,
    );
    expect(err).toBe(Code.Unauthenticated);
  });

  it("applies time-based rules: degraded workloads and pending claims only after their grace period", () => {
    const w = buildWorld("staging");
    const now = new Date();
    const ps = computeProblems(w, [], now, memoryOf(w));
    const pvc = ps.find((p) => p.summary?.ref?.kind?.kind === "PersistentVolumeClaim");
    expect(pvc?.reason).toBe("Pending");
    // A workload degraded "since now" is not reported yet…
    const fresh = buildWorld("dev-kind");
    const mem = memoryOf(fresh);
    for (const o of fresh.ofKind("Deployment")) mem.degraded.set(o.uid, now);
    const early = computeProblems(fresh, [], now, mem).filter((p) => p.reason === "Degraded");
    expect(early).toHaveLength(0);
    // …but is once five minutes have passed.
    const later = computeProblems(fresh, [], new Date(now.getTime() + 6 * 60_000), mem).filter((p) => p.reason === "Degraded");
    expect(later.length).toBeGreaterThan(0);
  });
});
