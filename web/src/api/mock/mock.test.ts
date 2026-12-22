import { describe, expect, it } from "vitest";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, createClient } from "@connectrpc/connect";
import { ContextService, LogService, ResourceService, StateService, WatchEvent_Type, StreamStatus_Code } from "../../gen/ketui/v1/services_pb";
import { KindRefSchema, ResourceRefSchema, type Summary } from "../../gen/ketui/v1/types_pb";
import { createMockTransport, mockControl } from "./index";
import { leaves } from "../../features/layout/tree";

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

  it("follows owned from a custom resource to a core kind and a CR of its group", async () => {
    const cert = create(ResourceRefSchema, { context: "staging", kind: { group: "cert-manager.io", kind: "Certificate" }, namespace: "payments", name: "api-tls" });
    const { added } = await snapshot({ context: "staging", selector: { case: "related", value: { from: cert, relation: "owned" } } });
    expect(added.map((s) => `${s.ref?.kind?.kind}/${s.ref?.name}`).sort()).toEqual(["CertificateRequest/api-tls-1", "Secret/api-tls"]);
    for await (const g of resources.watchGraph({ root: cert, depth: 1, namespaces: ["payments"] })) {
      expect(g.edges.filter((e) => e.relation === "owned").length).toBe(2);
      break;
    }
  });

  it("lists the policies that affect a route, with why, its backends and its Gateways", async () => {
    const related = async (kind: string, namespace: string, name: string, relation: string) => {
      const from = create(ResourceRefSchema, { context: "staging", kind: { group: "gateway.networking.k8s.io", kind }, namespace, name });
      const { added } = await snapshot({ context: "staging", selector: { case: "related", value: { from, relation } } });
      return added.map((s) => [s.ref?.name, s.status, s.fields.via].filter(Boolean).join(" | ")).sort();
    };
    expect(await related("HTTPRoute", "checkout", "shop", "policies")).toEqual([
      "gateway-defaults | Overridden | gateway/public",
      "shop-oidc | Accepted | this httproute",
      "shop-retries | Accepted | this httproute",
      "tls-1-3 | Accepted | gateway/public · listener https",
      "web-tls | Accepted | service/web",
    ]);
    expect(await related("TLSRoute", "checkout", "redis", "policies")).toHaveLength(2); // the Gateway's
    expect((await related("HTTPRoute", "checkout", "shop", "backends")).map((s) => s.split(" ")[0])).toEqual(["cart", "web"]);
    expect(await related("GRPCRoute", "payments", "ledger", "gateways")).toEqual(["public | Programmed"]);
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

  it("searches the warm cache by name, ranked and scoped", async () => {
    mockControl.addContext("cold-search");
    expect((await resources.search({ context: "cold-search", query: "api" })).summaries).toEqual([]); // cold: nothing
    await snapshot({ context: "staging", namespaces: ["payments"], selector: { case: "kind", value: { kind: create(KindRefSchema, { kind: "Pod" }) } } });
    const res = await resources.search({ context: "staging", namespaces: ["payments"], query: "API", limit: 10 });
    const names = res.summaries.map((s) => s.ref!.name);
    expect(names[0]).toBe("api");
    expect(names.length).toBeLessThanOrEqual(10);
    expect(res.summaries.every((s) => s.ref!.kind!.kind !== "Event")).toBe(true);
    expect(res.summaries.every((s) => !s.ref!.namespace || s.ref!.namespace === "payments")).toBe(true);
    // prefix matches come before substring matches
    const firstSub = names.findIndex((n) => !n.startsWith("api"));
    if (firstSub >= 0) expect(names.slice(firstSub).every((n) => !n.startsWith("api"))).toBe(true);
  });

  it("fills VolumeRef.namespace and drives_next", async () => {
    const pods = await snapshot({ context: "staging", namespaces: ["payments"], selector: { case: "kind", value: { kind: create(KindRefSchema, { kind: "Pod" }) } } });
    const pod = pods.added.find((s) => s.ref?.name.startsWith("api-"))!;
    const vols = pod.detail.case === "pod" ? pod.detail.value.volumes : [];
    expect(vols.find((v) => v.name === "api-config")?.namespace).toBe("payments");
    expect(vols.find((v) => v.name === "ca-bundle")?.namespace).toBe("shared");
    const layouts = (await createClient(StateService, transport).getLayouts({})).layouts;
    const dep = layouts.find((l) => l.kind?.kind === "Deployment")!;
    expect(dep.presets.map((p) => p.name)).toEqual(["overview", "debug"]);
    expect(leaves(dep.presets[0].root).map((p) => [p.id, p.drivesNext])).toEqual([["main", true], ["pods", true], ["events", false]]);
  });

  it("pre-flights exec", async () => {
    const pods = await snapshot({ context: "prod-eu", namespaces: ["payments"], selector: { case: "kind", value: { kind: create(KindRefSchema, { kind: "Pod" }) } } });
    const running = pods.added.find((s) => s.detail.case === "pod" && s.detail.value.phase === "Running" && s.detail.value.containers.every((c) => c.init || c.state === "running"))!;
    const ok = await resources.checkExec({ ref: running.ref });
    expect(ok.allowed).toBe(true);
    expect(ok.needsConfirmation).toBe(true);
    expect(ok.containers.length).toBeGreaterThan(0);
    const bad = await resources.checkExec({ ref: running.ref, container: "nope" });
    expect(bad.allowed).toBe(false);
    const ro = await resources.checkExec({ ref: create(ResourceRefSchema, { context: "prod-us", kind: { kind: "Pod" }, namespace: "checkout", name: "x" }) });
    expect(ro).toMatchObject({ allowed: false, reason: "context is read-only" });
  });
});
