// Obj → Summary, with health rules from technical-specs §6.3.
import { create } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { Health, ResourceRefSchema, SummarySchema, type ResourceRef, type Summary } from "../../gen/ketui/v1/types_pb";
import { kindRef } from "./kinds";
import { isPodReady, type Condition, type ManifestStatus, type MetricEntry, type MetricValue, type Obj, type World } from "./world";

const rfc3339 = (d: Date) => d.toISOString().replace(/\.\d+Z$/, "Z");

export function refOf(w: World, o: Obj): ResourceRef {
  return create(ResourceRefSchema, { context: w.context, kind: kindRef(o.kind), namespace: o.ns, name: o.name, uid: o.uid });
}

export function podStatus(o: Obj): string {
  const p = o.pod!;
  if (o.deleting) return "Terminating";
  for (const c of p.containers) if (c.init && c.state.startsWith("waiting:")) return `Init:${c.state.slice(8)}`;
  const main = p.containers.filter((c) => !c.init);
  for (const c of main) {
    if (c.state.startsWith("waiting:") && !["waiting:ContainerCreating", "waiting:Pending"].includes(c.state)) return c.state.slice(8);
  }
  for (const c of main) if (c.state === "terminated:OOMKilled") return "OOMKilled";
  if (p.phase === "Pending") return p.node ? "ContainerCreating" : "Pending";
  if (p.phase === "Succeeded") return "Completed";
  if (p.phase === "Failed") return "Failed";
  return p.phase;
}

function hpaHealth(status: ManifestStatus): [Health, string] {
  const conditions = status.conditions ?? [];
  const find = (type: string) => conditions.find((c) => c.type === type);
  const [current, desired] = [status.currentReplicas ?? 0, status.desiredReplicas ?? 0];
  if (find("ScalingActive")?.reason === "ScalingDisabled") return [Health.UNSPECIFIED, "Disabled"];
  const failed = [find("AbleToScale"), find("ScalingActive")].find((c) => c?.status === "False");
  if (failed) return [Health.ERROR, failed.reason];
  const limited = find("ScalingLimited");
  if (limited?.status === "True" && limited.reason === "TooManyReplicas") return [Health.WARNING, "At max"];
  if (desired !== current) return [Health.PROGRESSING, desired > current ? "Scaling up" : "Scaling down"];
  if (!conditions.length && !current) return [Health.PROGRESSING, "Pending"];
  return [Health.OK, "OK"];
}

const metricOf = (m: MetricEntry | undefined) => {
  const x = m?.resource ?? m?.pods ?? m?.external;
  return { name: m?.resource?.name ?? m?.pods?.metric.name ?? m?.external?.metric.name, target: x?.target, current: x?.current };
};

function metricText(v: MetricValue | undefined, type: string | undefined): string {
  if (type === "Utilization") return v?.averageUtilization === undefined ? "?" : `${v.averageUtilization}%`;
  return (type === "Value" ? v?.value : v?.averageValue) ?? "?";
}

/** An HPA's columns, status and health (contract cases: testdata/contract/hpa.json). */
export function hpaState({ spec, status: st }: NonNullable<Obj["manifest"]>): { fields: Record<string, string>; status: string; health: Health } {
  const [health, status] = hpaHealth(st);
  const [current, desired] = [st.currentReplicas ?? 0, st.desiredReplicas ?? 0];
  const metrics = (spec.metrics ?? []).map((m, i) => {
    const want = metricOf(m);
    const now = metricOf(st.currentMetrics?.[i]);
    const type = want.target?.type;
    return `${want.name} ${metricText(now.name === want.name ? now.current : undefined, type)}/${metricText(want.target, type)}`;
  });
  const moving = current !== desired && health !== Health.UNSPECIFIED && health !== Health.ERROR;
  const fields = {
    target: `${spec.scaleTargetRef!.kind}/${spec.scaleTargetRef!.name}`,
    metrics: metrics.join(", "),
    replicas: moving ? `${current} → ${desired}` : String(current),
    min: String(spec.minReplicas ?? 1),
    max: String(spec.maxReplicas),
    status,
  };
  return { fields, status, health };
}

/** A pod's status and health (contract cases: testdata/contract/pod-status.json). */
export function podState(o: Obj): { status: string; health: Health } {
  const status = podStatus(o);
  return { status, health: podHealth(o, status) };
}

function podHealth(o: Obj, status: string): Health {
  const restarts = o.pod!.containers.reduce((n, c) => n + c.restarts, 0);
  if (["CrashLoopBackOff", "ImagePullBackOff", "OOMKilled", "Error", "Failed"].includes(status.replace("Init:", "")) || status.startsWith("Err")) return Health.ERROR;
  if (status === "Completed") return Health.OK;
  if (status !== "Running" || !isPodReady(o)) return Health.PROGRESSING;
  if (restarts > 5) return Health.WARNING;
  return Health.OK;
}

/** Like Go's Duration.String: 1m30s, 1h0m5s. */
function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  const [h, m] = [Math.floor(s / 3600), Math.floor(s / 60) % 60];
  return `${h ? `${h}h` : ""}${h || m ? `${m}m` : ""}${s % 60}s`;
}

/** The Generic Summary: the first of the conditions that say how an object is doing. */
function genericState(conditions: Condition[]): [Health, string] {
  for (const type of ["Ready", "Available", "Programmed"]) {
    const c = conditions.find((x) => x.type === type);
    if (!c) continue;
    if (c.status === "False") return [Health.ERROR, c.reason || `Not${type}`];
    return c.status === "True" ? [Health.OK, type] : [Health.PROGRESSING, c.reason || "Unknown"];
  }
  return [Health.UNSPECIFIED, ""];
}

/** A policy's: what its Gateway says about it. */
function policyState(conditions: Condition[]): [Health, string] {
  const bad = conditions.find((c) => ["Accepted", "ResolvedRefs"].includes(c.type) && c.status === "False");
  if (bad) return [Health.ERROR, bad.reason];
  const warn = conditions.find((c) => ["Overridden", "Warning"].includes(c.type) && c.status === "True");
  return warn ? [Health.WARNING, warn.reason] : [Health.OK, "Accepted"];
}

const readyCondition = (ready: boolean, notReadyReason: string): Condition[] => [{ type: "Ready", status: ready ? "True" : "False", reason: ready ? "Ready" : notReadyReason }];

const cache = new Map<string, { rv: string; s: Summary }>();

export function summarize(w: World, o: Obj): Summary {
  // Workload summaries depend on their pods (computed status), so they aren't cached.
  const cacheable = !o.wl;
  if (cacheable) {
    const c = cache.get(o.uid);
    if (c && c.rv === o.rv) return c.s;
  }
  const s = build(w, o);
  if (cacheable) {
    cache.set(o.uid, { rv: o.rv, s });
    if (cache.size > 60_000) cache.clear();
  }
  return s;
}

function build(w: World, o: Obj): Summary {
  const fields: Record<string, string> = { age: rfc3339(o.created) };
  let health = Health.UNSPECIFIED;
  let status = "";
  let detail: Summary["detail"] = { case: undefined };

  switch (o.kind) {
    case "Pod": {
      const p = o.pod!;
      const main = p.containers.filter((c) => !c.init);
      ({ status, health } = podState(o));
      const restarts = main.reduce((n, c) => n + c.restarts, 0);
      Object.assign(fields, {
        ready: `${main.filter((c) => c.ready).length}/${main.length}`,
        status,
        restarts: String(restarts),
        node: p.node || "<none>",
        ip: p.ip || "<none>",
      });
      detail = {
        case: "pod",
        value: {
          $typeName: "ketui.v1.PodDetail",
          nodeName: p.node,
          phase: p.phase,
          podIp: p.ip,
          restarts,
          containers: p.containers.map((c) => ({ $typeName: "ketui.v1.ContainerStatus", name: c.name, image: c.image, ready: c.ready, restarts: c.restarts, state: c.state, init: !!c.init })),
          volumes: p.volumes.map((v) => ({ $typeName: "ketui.v1.VolumeRef", kind: v.kind, name: v.name, namespace: v.namespace ?? o.ns })),
          requests: { $typeName: "ketui.v1.ResourceAmounts", cpuMillis: BigInt(p.requests.cpu), memoryBytes: BigInt(p.requests.mem) },
          limits: { $typeName: "ketui.v1.ResourceAmounts", cpuMillis: BigInt(p.limits.cpu), memoryBytes: BigInt(p.limits.mem) },
        },
      };
      break;
    }
    case "Deployment":
    case "ReplicaSet":
    case "StatefulSet":
    case "DaemonSet": {
      const st = w.workloadStatus(o);
      if ((o.wl!.rolling || st.rolling) && !o.wl!.paused) health = Health.PROGRESSING;
      else if (st.ready === st.desired) health = Health.OK;
      else health = st.ready === 0 ? Health.ERROR : Health.WARNING;
      status = `${st.ready}/${st.desired} ready`;
      if (o.kind === "Deployment") Object.assign(fields, { ready: `${st.ready}/${st.desired}`, updated: String(st.updated), available: String(st.available) });
      else if (o.kind === "StatefulSet") fields.ready = `${st.ready}/${st.desired}`;
      else if (o.kind === "ReplicaSet") Object.assign(fields, { desired: String(st.desired), current: String(st.current), ready: String(st.ready) });
      else Object.assign(fields, { desired: String(st.desired), current: String(st.current), ready: String(st.ready), updated: String(st.updated), available: String(st.available) });
      detail = {
        case: "workload",
        value: {
          $typeName: "ketui.v1.WorkloadDetail",
          desired: st.desired,
          ready: st.ready,
          updated: st.updated,
          available: st.available,
          selector: o.wl!.selector,
          scalable: o.kind !== "DaemonSet",
          restartable: o.kind !== "ReplicaSet",
        },
      };
      break;
    }
    case "Job": {
      const st = w.workloadStatus(o);
      if (st.succeeded >= st.desired) {
        health = Health.OK;
        status = "Complete";
      } else if (st.failed > 0 && st.active === 0) {
        health = Health.ERROR;
        status = "Failed";
      } else if (o.job!.suspend) {
        health = Health.PROGRESSING;
        status = "Suspended";
      } else {
        health = Health.PROGRESSING;
        status = "Running";
      }
      const end = o.job!.end;
      Object.assign(fields, { status, completions: `${st.succeeded}/${st.desired}`, duration: end ? duration(end.getTime() - o.job!.start.getTime()) : "" });
      detail = { case: "workload", value: { $typeName: "ketui.v1.WorkloadDetail", desired: st.desired, ready: st.succeeded, updated: 0, available: 0, selector: o.wl?.selector ?? {}, scalable: false, restartable: false } };
      break;
    }
    case "CronJob": {
      const st = w.workloadStatus(o);
      health = Health.OK;
      status = o.job?.suspend ? "Suspended" : st.active ? "Active" : "Scheduled";
      Object.assign(fields, { schedule: o.job!.schedule ?? "", suspend: String(!!o.job!.suspend), active: String(st.active), last_schedule: o.job!.lastSchedule ? rfc3339(o.job!.lastSchedule) : "" });
      break;
    }
    case "Service": {
      const s = o.svc!;
      const pending = s.type === "LoadBalancer" && !s.externalIp;
      health = pending ? Health.PROGRESSING : Health.OK;
      status = pending ? "Pending" : s.type;
      const ports = s.ports.map((p) => p.split("->")[0]).join(",") || "<none>";
      Object.assign(fields, { type: s.type, cluster_ip: s.clusterIp, external_ip: s.externalIp || (pending ? "<pending>" : "<none>"), ports });
      detail = { case: "service", value: { $typeName: "ketui.v1.ServiceDetail", type: s.type, clusterIp: s.clusterIp, selector: s.selector, ports: s.ports } };
      break;
    }
    case "Node": {
      const n = o.node!;
      health = !n.ready ? Health.ERROR : n.pressure ? Health.WARNING : Health.OK;
      status = [n.ready ? "Ready" : "NotReady", n.pressure, n.unschedulable && "SchedulingDisabled"].filter(Boolean).join(",");
      Object.assign(fields, { status, roles: n.roles.join(",") || "<none>", version: n.kubelet, internal_ip: n.ip });
      detail = {
        case: "node",
        value: {
          $typeName: "ketui.v1.NodeDetail",
          ready: n.ready,
          unschedulable: n.unschedulable,
          roles: n.roles,
          kubeletVersion: n.kubelet,
          allocatable: { $typeName: "ketui.v1.ResourceAmounts", cpuMillis: BigInt(n.alloc.cpu), memoryBytes: BigInt(n.alloc.mem) },
        },
      };
      break;
    }
    case "Namespace":
      health = o.deleting ? Health.PROGRESSING : Health.OK;
      status = o.deleting ? "Terminating" : o.nsPhase ?? "Active";
      fields.status = status;
      break;
    case "Secret":
      health = Health.OK;
      fields.data = String(Object.keys(o.data ?? {}).length);
      fields.type = o.secretType ?? "Opaque";
      status = fields.type;
      break;
    case "PersistentVolumeClaim": {
      const c = o.pvc!;
      const bound = c.phase === "Bound";
      status = o.deleting ? "Terminating" : c.phase;
      health = c.phase === "Bound" ? Health.OK : c.phase === "Pending" ? Health.PROGRESSING : Health.ERROR;
      Object.assign(fields, { status, volume: c.volume, capacity: bound ? c.capacity : "", access_modes: bound ? c.accessModes : "", storage_class: c.storageClass });
      break;
    }
    case "PersistentVolume": {
      const v = o.pv!;
      status = v.phase;
      health = v.phase === "Bound" || v.phase === "Available" ? Health.OK : v.phase === "Failed" ? Health.ERROR : Health.WARNING;
      Object.assign(fields, { capacity: v.capacity, access_modes: v.accessModes, reclaim_policy: v.reclaim, status, claim: `${v.claimNs}/${v.claimName}`, storage_class: v.storageClass });
      break;
    }
    case "Event": {
      const e = o.ev!;
      health = e.type === "Warning" ? Health.WARNING : Health.OK;
      status = e.reason;
      Object.assign(fields, { last_seen: rfc3339(e.lastSeen), type: e.type, reason: e.reason, object: `${e.involvedKind.toLowerCase()}/${e.involvedName}`, message: e.message, count: String(e.count) });
      const inv = w.get(e.involvedUid);
      detail = {
        case: "event",
        value: {
          $typeName: "ketui.v1.EventDetail",
          type: e.type,
          reason: e.reason,
          message: e.message,
          count: e.count,
          lastSeen: timestampFromDate(e.lastSeen),
          firstSeen: timestampFromDate(o.created < e.lastSeen ? o.created : e.lastSeen),
          involved: create(ResourceRefSchema, { context: w.context, kind: kindRef(e.involvedKind), namespace: e.involvedNs, name: e.involvedName, uid: inv ? inv.uid : e.involvedUid }),
        },
      };
      break;
    }
    case "Ingress": {
      const i = o.ing!;
      health = i.address ? Health.OK : Health.PROGRESSING;
      status = i.address ? "Ready" : "Pending";
      Object.assign(fields, { class: i.className, hosts: i.hosts.join(","), address: i.address, ports: "80,443" });
      break;
    }
    case "Certificate": {
      const c = o.cert!;
      [health, status] = genericState(readyCondition(c.ready, "Issuing"));
      Object.assign(fields, { ready: c.ready ? "True" : "False", secret: c.secret, issuer: c.issuer });
      break;
    }
    case "Kustomization": {
      const f = o.flux!;
      [health, status] = genericState(readyCondition(f.ready, "BuildFailed"));
      Object.assign(fields, { ready: f.ready ? "True" : "False", suspended: f.suspended ? "True" : "False", status: f.message });
      break;
    }
    case "HorizontalPodAutoscaler": {
      const h = hpaState(o.manifest!);
      ({ health, status } = h);
      Object.assign(fields, h.fields);
      break;
    }
    case "HTTPRoute":
    case "GRPCRoute":
    case "TLSRoute":
      break; // no status the Generic Summary reads
    case "Gateway":
    case "BackendTLSPolicy":
    case "SecurityPolicy":
    case "BackendTrafficPolicy":
    case "ClientTrafficPolicy": {
      const { conditions, ancestors } = o.manifest!.status;
      [health, status] = ancestors ? policyState(ancestors[0].conditions) : genericState(conditions ?? []);
      break;
    }
    case "CertificateRequest": {
      const c = o.cert!; // the parent Certificate's data
      [health, status] = genericState(readyCondition(c.ready, "Failed"));
      Object.assign(fields, { approved: "True", ready: c.ready ? "True" : "False", issuer: c.issuer });
      break;
    }
  }

  return create(SummarySchema, {
    ref: refOf(w, o),
    resourceVersion: o.rv,
    created: timestampFromDate(o.created),
    health,
    status,
    owners: o.owners.map((ow) => ({ kind: kindRef(ow.kind), name: ow.name, uid: ow.uid, controller: ow.controller })),
    labels: o.labels,
    fields,
    deleting: o.deleting,
    detail,
  });
}
