import { describe, expect, it } from "vitest";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, createClient } from "@connectrpc/connect";
import { ContextService, LogService, ResourceService, StateService, WatchEvent_Type, StreamStatus_Code } from "../../gen/ketui/v1/services_pb";
import { KindRefSchema, ResourceRefSchema, type Summary } from "../../gen/ketui/v1/types_pb";
import { createMockTransport } from "./index";

const transport = createMockTransport();
const resources = createClient(ResourceService, transport);

async function snapshot(req: Parameters<typeof resources.watch>[0]): Promise<{ added: Summary[]; status?: StreamStatus_Code }> {
  const ac = new AbortController();
  const added: Summary[] = [];
  try {
    for await (const ev of resources.watch(req, { signal: ac.signal })) {
      if (ev.type === WatchEvent_Type.ADDED) added.push(...ev.summaries);
      else if (ev.type === WatchEvent_Type.SYNCED) return { added };
      else if (ev.type === WatchEvent_Type.STATUS) return { added, status: ev.status?.code };
    }
  } finally {
    ac.abort();
  }
  return { added };
}

async function code(p: Promise<unknown>): Promise<Code | undefined> {
  try {
    await p;
  } catch (e) {
    return ConnectError.from(e).code;
  }
  return undefined;
}

describe("mock transport", () => {
  it("lists contexts", async () => {
    const res = await createClient(ContextService, transport).listContexts({});
    expect(res.contexts.map((c) => c.name)).toContain("prod-eu");
    expect(res.contexts.find((c) => c.name === "prod-eu")?.protected).toBe(true);
  });

  it("watches pods: ADDED… then SYNCED", async () => {
    const { added } = await snapshot({ context: "staging", namespaces: ["payments"], selector: { case: "kind", value: { kind: create(KindRefSchema, { kind: "Pod" }) } } });
    expect(added.length).toBeGreaterThan(5);
    expect(added.every((s) => s.ref?.namespace === "payments")).toBe(true);
    expect(added.some((s) => s.status === "CrashLoopBackOff")).toBe(true);
  });

  it("serves the 10k-pod scale-test namespace", async () => {
    const { added } = await snapshot({ context: "staging", namespaces: ["scale-test"], selector: { case: "kind", value: { kind: create(KindRefSchema, { kind: "Pod" }) } } });
    expect(added.length).toBe(10_000);
  });

  it("follows the pods relation of a deployment", async () => {
    const { added } = await snapshot({
      context: "staging",
      namespaces: ["payments"],
      selector: { case: "related", value: { from: create(ResourceRefSchema, { context: "staging", kind: { group: "apps", kind: "Deployment" }, namespace: "payments", name: "api" }), relation: "pods" } },
    });
    expect(added.length).toBe(3);
    expect(added.every((s) => s.ref?.name.startsWith("api-"))).toBe(true);
  });

  it("reports forbidden secrets in prod-eu", async () => {
    const { status } = await snapshot({ context: "prod-eu", namespaces: [], selector: { case: "kind", value: { kind: create(KindRefSchema, { kind: "Secret" }) } } });
    expect(status).toBe(StreamStatus_Code.FORBIDDEN);
  });

  it("enforces protection", async () => {
    const ref = (context: string) => create(ResourceRefSchema, { context, kind: { group: "apps", kind: "Deployment" }, namespace: "payments", name: "api" });
    expect(await code(resources.delete({ ref: ref("prod-eu") }))).toBe(Code.FailedPrecondition);
    expect(await code(resources.delete({ ref: ref("prod-us"), confirmName: "api" }))).toBe(Code.PermissionDenied);
  });

  it("returns a conflict on stale apply", async () => {
    const ref = create(ResourceRefSchema, { context: "staging", kind: { kind: "ConfigMap" }, namespace: "payments", name: "api-config" });
    const obj = await resources.getObject({ ref });
    expect(obj.yaml).toContain("kind: ConfigMap");
    const ok = await resources.apply({ ref, yaml: obj.yaml.replace("LOG_LEVEL: info", "LOG_LEVEL: debug"), resourceVersion: obj.resourceVersion });
    expect(ok.conflict).toBe(false);
    const stale = await resources.apply({ ref, yaml: obj.yaml, resourceVersion: obj.resourceVersion });
    expect(stale.conflict).toBe(true);
    expect(stale.currentYaml).toContain("LOG_LEVEL: debug");
  });

  it("streams logs and state", async () => {
    const pods = await snapshot({ context: "staging", namespaces: ["payments"], selector: { case: "kind", value: { kind: create(KindRefSchema, { kind: "Pod" }) } } });
    const pod = pods.added.find((s) => s.ref?.name.startsWith("api-"))!;
    const lines: string[] = [];
    for await (const chunk of createClient(LogService, transport).logs({ ref: pod.ref, follow: false, tailLines: 50n })) lines.push(...chunk.lines.map((l) => l.text));
    expect(lines.length).toBe(50);
    const state = createClient(StateService, transport);
    await state.saveState({ uiStateJson: '{"v":1}' });
    expect((await state.getState({})).uiStateJson).toBe('{"v":1}');
  });

  it("emits live ADDED events on scale and builds a graph", async () => {
    const dep = create(ResourceRefSchema, { context: "dev-kind", kind: { group: "apps", kind: "Deployment" }, namespace: "demo", name: "echo" });
    const ac = new AbortController();
    let synced = false;
    let added = 0;
    for await (const ev of resources.watch({ context: "dev-kind", selector: { case: "related", value: { from: dep, relation: "pods" } } }, { signal: ac.signal })) {
      if (ev.type === WatchEvent_Type.SYNCED) {
        synced = true;
        await resources.scale({ ref: dep, replicas: 4 });
      } else if (synced && ev.type === WatchEvent_Type.ADDED) {
        added += ev.summaries.length;
        if (added >= 2) break;
      }
    }
    ac.abort();
    expect(added).toBe(2);
    for await (const g of resources.watchGraph({ root: dep, depth: 2, namespaces: ["demo"] })) {
      expect(g.nodes.some((n) => n.summary?.ref?.kind?.kind === "ReplicaSet")).toBe(true);
      expect(g.nodes.some((n) => n.summary?.ref?.kind?.kind === "Pod")).toBe(true);
      expect(g.edges.length).toBeGreaterThan(2);
      break;
    }
  });
});
