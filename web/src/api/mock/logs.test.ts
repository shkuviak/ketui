import { describe, expect, it } from "vitest";
import { create } from "@bufbuild/protobuf";
import { createClient } from "@connectrpc/connect";
import { LogService, ResourceService, WatchEvent_Type } from "../../gen/ketui/v1/services_pb";
import { KindRefSchema, ResourceRefSchema, type Summary } from "../../gen/ketui/v1/types_pb";
import { createMockTransport } from "./index";

const transport = createMockTransport();

async function pods(): Promise<Summary[]> {
  const ac = new AbortController();
  const out: Summary[] = [];
  for await (const ev of createClient(ResourceService, transport).watch(
    { context: "staging", namespaces: ["payments"], selector: { case: "kind", value: { kind: create(KindRefSchema, { kind: "Pod" }) } } },
    { signal: ac.signal },
  )) {
    if (ev.type === WatchEvent_Type.ADDED) out.push(...ev.summaries);
    if (ev.type === WatchEvent_Type.SYNCED) break;
  }
  ac.abort();
  return out;
}

describe("mock bulk logs (LogsRequest.refs)", () => {
  it("interleaves several pods, dedupes, and reports a missing ref without failing", async () => {
    const all = (await pods()).filter((s) => s.health !== 0);
    const [a, b] = all;
    const missing = create(ResourceRefSchema, { context: "staging", kind: { kind: "Pod" }, namespace: "payments", name: "nope" });
    const seen = new Set<string>();
    const errors: string[] = [];
    for await (const chunk of createClient(LogService, transport).logs({ ref: a.ref, refs: [b.ref!, a.ref!, missing], follow: false, tailLines: 20n })) {
      for (const l of chunk.lines) seen.add(l.pod);
      if (chunk.error) errors.push(chunk.error);
    }
    expect(seen.has(a.ref!.name) || seen.has(b.ref!.name)).toBe(true);
    expect([...seen].every((p) => p === a.ref!.name || p === b.ref!.name)).toBe(true);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("nope");
  });
});

describe("mock workload logs follow pods (US-8.6)", () => {
  it("reports a deleted pod and follows its replacement", async () => {
    const all = await pods();
    const pod = all.find((s) => s.owners.some((o) => o.kind?.kind === "ReplicaSet") && s.status === "Running")!;
    const rs = pod.owners.find((o) => o.kind?.kind === "ReplicaSet")!;
    const ref = create(ResourceRefSchema, { context: "staging", kind: { group: "apps", kind: "ReplicaSet" }, namespace: pod.ref!.namespace, name: rs.name });
    const ac = new AbortController();
    const infos: string[] = [];
    let deleted = false;
    const done = (async () => {
      for await (const chunk of createClient(LogService, transport).logs({ ref, follow: true, tailLines: 5n }, { signal: ac.signal })) {
        if (chunk.info) infos.push(chunk.info);
        if (!deleted) {
          deleted = true;
          await createClient(ResourceService, transport).delete({ ref: pod.ref, confirmName: pod.ref!.name });
        }
        if (infos.some((i) => i === `pod ${pod.ref!.name} deleted`) && infos.some((i) => i.startsWith("new pod "))) return;
      }
    })();
    await Promise.race([done, new Promise((r) => setTimeout(r, 25_000))]);
    ac.abort();
    expect(infos).toContain(`pod ${pod.ref!.name} deleted`);
    expect(infos.some((i) => i.startsWith("new pod "))).toBe(true);
  }, 30_000);
});

describe("mock logs time range (LogsRequest.sinceSeconds)", () => {
  it("returns only lines newer than the range", async () => {
    const pod = (await pods()).find((s) => s.health !== 0)!;
    const read = async (sinceSeconds: bigint) => {
      const times: number[] = [];
      for await (const chunk of createClient(LogService, transport).logs({ ref: pod.ref, follow: false, tailLines: 50_000n, sinceSeconds, timestamps: true }))
        for (const l of chunk.lines) times.push(Date.parse(l.timestamp));
      return times;
    };
    const all = await read(0n);
    const recent = await read(300n);
    const cutoff = Date.now() - 300_000 - 5_000;
    expect(all.some((t) => t < cutoff)).toBe(true);
    expect(recent.length).toBeGreaterThan(0);
    expect(recent.every((t) => t >= cutoff)).toBe(true);
  });
});
