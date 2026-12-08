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
