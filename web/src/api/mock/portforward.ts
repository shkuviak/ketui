// Mock PortForwardService: fake sessions with the Backend's state machine (technical-specs §7.1).
// Nothing listens locally: the address is shown, but opening it reaches nothing.
import { clone, create } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError, type ServiceImpl } from "@connectrpc/connect";
import {
  ForwardPortSchema,
  PortForward_State,
  PortForwardSchema,
  type ForwardPort,
  type PortForward,
  type PortForwardService,
  type WatchPortForwardsResponse,
} from "../../gen/ketui/v1/portforward_pb";
import type { ResourceRef } from "../../gen/ketui/v1/types_pb";
import { related } from "./relations";
import { Channel, guard, latency, sleep } from "./util";
import { isPodReady, type Obj, type World } from "./world";

/** What the mock transport shares with this service. */
export interface PortForwardDeps {
  ctx(name: string): { name: string; protected: boolean; readOnly: boolean; authError: boolean };
  world(context: string): World;
  findRef(w: World, ref: ResourceRef | undefined): Obj | undefined;
  checkMutation(context: string, ref: ResourceRef | undefined, confirmName: string): void;
}

const WORKLOADS = new Set(["Deployment", "StatefulSet", "DaemonSet", "ReplicaSet"]);

interface Session {
  pf: PortForward;
  context: string;
  kind: "pod" | "service" | "workload";
  /** Port asked for: a number, else a name. */
  port: number;
  portName: string;
  unsub: () => void;
  timers: Set<ReturnType<typeof setTimeout>>;
}

const sessions: Session[] = [];
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

/** Mock-only: clears every session (tests). */
export function resetPortForwards(): void {
  for (const s of sessions.splice(0)) stopSession(s);
  notify();
}

function stopSession(s: Session) {
  s.unsub();
  for (const t of s.timers) clearTimeout(t);
  s.timers.clear();
}

function later(s: Session, ms: number, fn: () => void) {
  const t = setTimeout(() => {
    s.timers.delete(t);
    fn();
  }, ms);
  s.timers.add(t);
}

const WELL_KNOWN: Record<number, string> = { 80: "http", 8080: "http", 443: "https", 8443: "https", 9090: "metrics", 9153: "metrics", 5432: "postgres", 6379: "redis", 3000: "http", 9200: "http", 53: "dns", 9901: "admin", 6443: "https" };

/** "80/TCP->8080" → service port 80, protocol TCP, target 8080. */
function parseSvcPort(s: string): { port: number; protocol: string; target: number } {
  const m = s.match(/^(\d+)\/(\w+)(?:->(\d+))?$/);
  if (!m) return { port: Number(s) || 0, protocol: "TCP", target: Number(s) || 0 };
  return { port: Number(m[1]), protocol: m[2], target: m[3] ? Number(m[3]) : Number(m[1]) };
}

function matches(sel: Record<string, string>, labels: Record<string, string>) {
  const keys = Object.keys(sel);
  return keys.length > 0 && keys.every((k) => labels[k] === sel[k]);
}

/** The mock pods declare no ports: derive them from the Services selecting them (else http 8080). */
function containerPorts(w: World, ns: string, labels: Record<string, string>, container: string): ForwardPort[] {
  const seen = new Set<number>();
  const out: ForwardPort[] = [];
  for (const svc of w.ofKind("Service")) {
    if (svc.ns !== ns || !matches(svc.svc!.selector, labels)) continue;
    for (const p of svc.svc!.ports.map(parseSvcPort)) {
      if (seen.has(p.target)) continue;
      seen.add(p.target);
      out.push(create(ForwardPortSchema, { name: WELL_KNOWN[p.target] ?? "", port: p.target, protocol: p.protocol, container }));
    }
  }
  if (!out.length) out.push(create(ForwardPortSchema, { name: "http", port: 8080, protocol: "TCP", container }));
  return out;
}

function podPorts(w: World, pod: Obj): ForwardPort[] {
  return containerPorts(w, pod.ns, pod.labels, pod.pod!.containers.find((c) => !c.init)?.name ?? "");
}

function targetPorts(w: World, o: Obj, pod: Obj | undefined): ForwardPort[] {
  switch (o.kind) {
    case "Pod":
      return podPorts(w, o);
    case "Service":
      return o.svc!.ports.map((s) => {
        const p = parseSvcPort(s);
        return create(ForwardPortSchema, { name: WELL_KNOWN[p.port] ?? "", port: p.port, protocol: p.protocol, targetPort: p.target });
      });
    default:
      if (pod) return podPorts(w, pod);
      return containerPorts(w, o.ns, o.wl?.template.labels ?? o.labels, o.wl?.template.containers[0]?.name ?? "");
  }
}

function readyPods(w: World, o: Obj): Obj[] {
  return related(w, o, "pods")
    .filter(isPodReady)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Target → ready pod + pod port, like the Backend (named ports, service targetPort). */
function resolve(w: World, o: Obj, port: number, portName: string): { pod: Obj; remote: number; name: string; servicePort: number } {
  const pick = (pods: Obj[]) => pods[0];
  if (o.kind === "Pod") {
    if (o.deleting) throw new ConnectError(`pod "${o.name}" is terminating`, Code.FailedPrecondition);
    if (o.pod!.phase !== "Running") throw new ConnectError(`pod "${o.name}" is not running (phase ${o.pod!.phase})`, Code.FailedPrecondition);
    return { pod: o, ...podPort(w, o, port, portName), servicePort: 0 };
  }
  if (o.kind === "Service") {
    const sp = o.svc!.ports.map(parseSvcPort).find((p) => (port ? p.port === port : (WELL_KNOWN[p.port] ?? "") === portName));
    if (!sp) throw new ConnectError(`service "${o.name}" has no port ${port || JSON.stringify(portName)}`, Code.InvalidArgument);
    if (sp.protocol !== "TCP") throw new ConnectError(`service port ${sp.port} is ${sp.protocol}: only TCP can be forwarded`, Code.InvalidArgument);
    if (!Object.keys(o.svc!.selector).length) throw new ConnectError(`service "${o.name}" has no selector, so no pod to forward to`, Code.FailedPrecondition);
    const pod = pick(readyPods(w, o));
    if (!pod) throw new ConnectError(`no ready pod for service "${o.name}"`, Code.FailedPrecondition);
    return { pod, remote: sp.target, name: WELL_KNOWN[sp.target] ?? WELL_KNOWN[sp.port] ?? "", servicePort: sp.port };
  }
  const pod = pick(readyPods(w, o));
  if (!pod) throw new ConnectError(`no ready pod for ${o.kind} "${o.name}"`, Code.FailedPrecondition);
  return { pod, ...podPort(w, pod, port, portName), servicePort: 0 };
}

function podPort(w: World, pod: Obj, port: number, portName: string): { remote: number; name: string } {
  const ports = podPorts(w, pod);
  if (port) return { remote: port, name: ports.find((p) => p.port === port)?.name ?? "" };
  const p = ports.find((x) => x.name === portName);
  if (!p) throw new ConnectError(`pod "${pod.name}" has no TCP port named "${portName}"`, Code.InvalidArgument);
  return { remote: p.port, name: p.name };
}

function rbacDenied(context: string, o: Obj): string {
  // Same demo rule as exec: prod-eu can't reach into kube-system.
  if (context === "prod-eu" && o.ns === "kube-system")
    return `not allowed to port-forward to pods in namespace "kube-system" (RBAC: create pods/portforward): User "dev@corp" cannot create resource "pods/portforward"`;
  return "";
}

function kindOf(o: Obj): Session["kind"] {
  if (o.kind === "Pod") return "pod";
  if (o.kind === "Service") return "service";
  return "workload";
}

function checkKind(o: Obj | undefined, ref: ResourceRef | undefined): Obj {
  if (!o) throw new ConnectError(`${ref?.kind?.kind ?? "resource"} "${ref?.name ?? ""}" not found`, Code.NotFound);
  if (o.kind !== "Pod" && o.kind !== "Service" && !WORKLOADS.has(o.kind))
    throw new ConnectError(`port-forward needs a Pod, Service, Deployment, StatefulSet, DaemonSet or ReplicaSet, not ${o.kind}`, Code.InvalidArgument);
  return o;
}

let freePort = 40_000 + Math.floor(Math.random() * 2000);

function list(context: string): WatchPortForwardsResponse {
  return {
    $typeName: "ketui.v1.WatchPortForwardsResponse",
    portForwards: sessions.filter((s) => !context || s.context === context).map((s) => clone(PortForwardSchema, s.pf)),
  };
}

function update(s: Session, p: Partial<PortForward>) {
  Object.assign(s.pf, p);
  notify();
}

/** Follow the forwarded pod: when it goes away, a Pod target fails, others reconnect to another ready pod. */
function follow(deps: PortForwardDeps, s: Session) {
  s.unsub();
  const w = deps.world(s.context);
  const podName = s.pf.pod;
  s.unsub = w.subscribe((changes) => {
    const gone = changes.find((c) => c.obj.kind === "Pod" && c.obj.ns === s.pf.target?.namespace && c.obj.name === podName && (c.type === "DELETED" || c.obj.deleting));
    if (!gone) return;
    s.unsub();
    s.unsub = () => {};
    const reason = gone.type === "DELETED" ? `pod "${podName}" was deleted` : `pod "${podName}" is terminating`;
    if (s.kind === "pod") {
      update(s, { state: PortForward_State.FAILED, error: reason });
      return;
    }
    update(s, { state: PortForward_State.RECONNECTING, error: reason });
    reconnect(deps, s, 500);
  });
}

function reconnect(deps: PortForwardDeps, s: Session, delay: number) {
  later(s, delay, () => {
    if (!sessions.includes(s)) return;
    const w = deps.world(s.context);
    try {
      const o = checkKind(deps.findRef(w, s.pf.target), s.pf.target);
      const r = resolve(w, o, s.port, s.portName);
      update(s, { state: PortForward_State.ACTIVE, error: "", pod: r.pod.name, remotePort: r.remote, portName: r.name || s.pf.portName });
      follow(deps, s);
    } catch (e) {
      update(s, { error: e instanceof ConnectError ? e.rawMessage : String(e) });
      reconnect(deps, s, Math.min(delay * 2, 10_000));
    }
  });
}

/** A trickle of fake traffic so the list looks alive. */
function traffic(s: Session) {
  later(s, 2000 + Math.random() * 3000, () => {
    if (!sessions.includes(s)) return;
    if (s.pf.state === PortForward_State.ACTIVE && Math.random() < 0.5) {
      update(s, { connections: s.pf.connections + 1n, bytesIn: s.pf.bytesIn + BigInt(Math.floor(2000 + Math.random() * 40_000)), bytesOut: s.pf.bytesOut + BigInt(Math.floor(300 + Math.random() * 2000)) });
    }
    traffic(s);
  });
}

export function portForwardService(deps: PortForwardDeps): Partial<ServiceImpl<typeof PortForwardService>> {
  return {
    async checkPortForward(req, ctx) {
      await latency(ctx.signal);
      const c = deps.ctx(req.ref?.context ?? "");
      if (c.authError) throw new ConnectError(`context "${c.name}": credentials expired`, Code.Unauthenticated);
      const deny = (reason: string, ports: ForwardPort[] = [], pod = "") => ({ allowed: false, reason, needsConfirmation: c.protected, ports, pod });
      if (c.readOnly) return { ...deny("context is read-only"), needsConfirmation: false };
      const w = deps.world(c.name);
      const o = deps.findRef(w, req.ref);
      if (!o) return deny(`${req.ref?.kind?.kind ?? "resource"} "${req.ref?.name ?? ""}" not found`);
      checkKind(o, req.ref);
      let pod: Obj | undefined;
      let reason = "";
      try {
        const first = targetPorts(w, o, undefined).find((p) => p.protocol === "TCP");
        pod = resolve(w, o, first?.port ?? 8080, "").pod;
      } catch (e) {
        reason = e instanceof ConnectError ? e.rawMessage : String(e);
      }
      const ports = targetPorts(w, o, pod);
      if (reason) return deny(reason, ports);
      const denied = rbacDenied(c.name, o);
      if (denied) return deny(denied, ports, pod?.name);
      return { allowed: true, reason: "", needsConfirmation: c.protected, ports, pod: pod?.name ?? "" };
    },

    async startPortForward(req, ctx) {
      await latency(ctx.signal);
      const context = req.ref?.context ?? "";
      deps.checkMutation(context, req.ref, req.confirmName);
      if (!req.remotePort && !req.remotePortName) throw new ConnectError("remote_port (1-65535) or remote_port_name is required", Code.InvalidArgument);
      if (req.localPort < 0 || req.localPort > 65535) throw new ConnectError("local_port must be 0-65535", Code.InvalidArgument);
      const w = deps.world(context);
      const o = checkKind(deps.findRef(w, req.ref), req.ref);
      const r = resolve(w, o, req.remotePort, req.remotePortName);
      const denied = rbacDenied(context, o);
      if (denied) throw new ConnectError(denied, Code.PermissionDenied);
      if (req.localPort && req.localPort < 1024) throw new ConnectError(`local port ${req.localPort} needs privileges: pick a port ≥ 1024`, Code.FailedPrecondition);
      const used = new Set(sessions.filter((s) => s.pf.state !== PortForward_State.FAILED).map((s) => s.pf.localPort));
      if (req.localPort && used.has(req.localPort)) throw new ConnectError(`local port ${req.localPort} is already in use`, Code.FailedPrecondition);
      let local = req.localPort;
      if (!local) {
        while (used.has(freePort)) freePort++;
        local = freePort++;
      }
      await sleep(250, ctx.signal); // dialling the pod
      const address = `127.0.0.1:${local}`;
      const s: Session = {
        context,
        kind: kindOf(o),
        port: req.remotePort,
        portName: req.remotePortName,
        unsub: () => {},
        timers: new Set(),
        pf: create(PortForwardSchema, {
          id: `pf-${Math.random().toString(16).slice(2, 14)}`,
          target: { ...req.ref!, uid: "" },
          pod: r.pod.name,
          remotePort: r.remote,
          servicePort: r.servicePort,
          portName: r.name,
          localPort: local,
          address,
          url: `http://${address}`,
          state: PortForward_State.ACTIVE,
          started: timestampFromDate(new Date()),
        }),
      };
      sessions.push(s);
      follow(deps, s);
      traffic(s);
      notify();
      return clone(PortForwardSchema, s.pf);
    },

    async stopPortForward(req, ctx) {
      await latency(ctx.signal);
      const i = sessions.findIndex((s) => s.pf.id === req.id);
      if (i < 0) throw new ConnectError(`port-forward "${req.id}" not found`, Code.NotFound);
      const [s] = sessions.splice(i, 1);
      stopSession(s);
      notify();
      return {};
    },

    async *watchPortForwards(req, ctx) {
      guard();
      const ch = new Channel<WatchPortForwardsResponse>(ctx.signal);
      const l = () => ch.push(list(req.context));
      listeners.add(l);
      ch.finally(() => listeners.delete(l));
      ch.push(list(req.context));
      for await (const v of ch) yield v;
    },
  };
}
