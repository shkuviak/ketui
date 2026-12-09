import { afterEach, describe, expect, it } from "vitest";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, createClient } from "@connectrpc/connect";
import { PortForward_State, PortForwardService, type PortForward } from "../../gen/ketui/v1/portforward_pb";
import { ResourceService } from "../../gen/ketui/v1/services_pb";
import { ResourceRefSchema } from "../../gen/ketui/v1/types_pb";
import { createMockTransport } from "./index";
import { resetPortForwards } from "./portforward";

const transport = createMockTransport();
const pf = createClient(PortForwardService, transport);
const resources = createClient(ResourceService, transport);

const ref = (context: string, group: string, kind: string, name: string, namespace = "payments") =>
  create(ResourceRefSchema, { context, kind: { group, version: "v1", kind }, namespace, name });

async function code(p: Promise<unknown>): Promise<Code | undefined> {
  try {
    await p;
  } catch (e) {
    return ConnectError.from(e).code;
  }
  return undefined;
}

/** Reads WatchPortForwards until `pred` holds. */
async function until(pred: (l: PortForward[]) => boolean, timeoutMs = 8000): Promise<PortForward[]> {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    for await (const res of pf.watchPortForwards({ context: "" }, { signal: ac.signal })) {
      if (pred(res.portForwards)) return res.portForwards;
    }
  } finally {
    clearTimeout(t);
    ac.abort();
  }
  throw new Error("condition not reached");
}

afterEach(() => resetPortForwards());

describe("mock PortForwardService", () => {
  it("pre-flight: service ports with target ports, the resolved pod, protection", async () => {
    const svc = await pf.checkPortForward({ ref: ref("staging", "", "Service", "api") });
    expect(svc.allowed).toBe(true);
    expect(svc.needsConfirmation).toBe(false);
    expect(svc.pod).toMatch(/^api-/);
    expect(svc.ports.map((p) => [p.port, p.targetPort])).toEqual([[80, 8080], [9901, 9901]]);

    const prod = await pf.checkPortForward({ ref: ref("prod-eu", "", "Service", "api") });
    expect(prod.allowed && prod.needsConfirmation).toBe(true);
    const ro = await pf.checkPortForward({ ref: ref("prod-us", "", "Service", "cart", "checkout") });
    expect(ro).toMatchObject({ allowed: false, reason: "context is read-only" });

    const deploy = await pf.checkPortForward({ ref: ref("staging", "apps", "Deployment", "api") });
    expect(deploy.allowed).toBe(true);
    expect(deploy.ports[0]).toMatchObject({ port: 8080, name: "http" });
  });

  it("starts, lists and stops; enforces read-only and the Protected-Context confirmation", async () => {
    expect(await code(pf.startPortForward({ ref: ref("prod-us", "", "Service", "cart", "checkout"), remotePort: 80, localPort: 0 }))).toBe(Code.PermissionDenied);
    expect(await code(pf.startPortForward({ ref: ref("prod-eu", "", "Service", "api"), remotePort: 80, localPort: 0 }))).toBe(Code.FailedPrecondition);
    expect(await code(pf.startPortForward({ ref: ref("staging", "", "Service", "api"), remotePort: 80, localPort: 80 }))).toBe(Code.FailedPrecondition);

    const started = await pf.startPortForward({ ref: ref("staging", "", "Service", "api"), remotePort: 80, localPort: 18080 });
    expect(started).toMatchObject({ state: PortForward_State.ACTIVE, localPort: 18080, remotePort: 8080, servicePort: 80, address: "127.0.0.1:18080", url: "http://127.0.0.1:18080" });
    expect(await code(pf.startPortForward({ ref: ref("staging", "", "Service", "api"), remotePort: 80, localPort: 18080 }))).toBe(Code.FailedPrecondition);
    const prod = await pf.startPortForward({ ref: ref("prod-eu", "", "Service", "api"), remotePort: 80, localPort: 0, confirmName: "api" });
    expect(prod.localPort).toBeGreaterThan(1024);

    await until((l) => l.length === 2);
    const onlyProd = pf.watchPortForwards({ context: "prod-eu" });
    for await (const res of onlyProd) {
      expect(res.portForwards.map((p) => p.id)).toEqual([prod.id]);
      break;
    }
    await pf.stopPortForward({ id: started.id });
    await until((l) => l.length === 1 && l[0].id === prod.id);
    expect(await code(pf.stopPortForward({ id: started.id }))).toBe(Code.NotFound);
  });

  it("a Service target reconnects to another ready pod; a Pod target fails", async () => {
    const svc = await pf.startPortForward({ ref: ref("staging", "", "Service", "api"), remotePort: 80, localPort: 0 });
    const pod = await pf.startPortForward({ ref: ref("staging", "", "Pod", svc.pod), remotePort: 8080, localPort: 0 });
    await resources.delete({ ref: ref("staging", "", "Pod", svc.pod), confirmName: "" });

    const l = await until((l) => l.find((p) => p.id === pod.id)?.state === PortForward_State.FAILED);
    expect(l.find((p) => p.id === pod.id)?.error).toMatch(/terminating|deleted/);
    const after = await until((l) => {
      const s = l.find((p) => p.id === svc.id);
      return s?.state === PortForward_State.ACTIVE && s.pod !== svc.pod;
    });
    const s = after.find((p) => p.id === svc.id)!;
    expect(s.localPort).toBe(svc.localPort);
    expect(s.error).toBe("");
  }, 15000);
});
