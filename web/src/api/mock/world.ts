// The fake cluster model of one Context, plus its live simulation.
import { isNamespaced } from "./kinds";
import { newUid, pick, rng, suffix } from "./util";

export type VolKind = "ConfigMap" | "Secret" | "PersistentVolumeClaim";
export interface Vol {
  kind: VolKind;
  name: string;
  /** Only set for the (demo-only) cross-namespace mount. */
  namespace?: string;
}
export interface Amounts {
  cpu: number; // millicores
  mem: number; // bytes
}
export interface ContainerSpec {
  name: string;
  image: string;
}
export interface Container extends ContainerSpec {
  ready: boolean;
  restarts: number;
  state: string; // "running", "waiting:CrashLoopBackOff", "terminated:Completed"
  init?: boolean;
}
/** How pods built from a template misbehave. */
export type Failure = "crash" | "imagepull" | "oom" | "pending" | "complete" | "fail" | undefined;

export interface Template {
  labels: Record<string, string>;
  containers: ContainerSpec[];
  initContainers?: ContainerSpec[];
  volumes: Vol[];
  requests: Amounts;
  limits: Amounts;
  failure?: Failure;
  /** Per-ordinal failure override (for mixed health within one workload). */
  failAt?: Record<number, Failure>;
}
export interface PodState {
  node: string;
  phase: string; // Pending | Running | Succeeded | Failed
  ip: string;
  containers: Container[];
  volumes: Vol[];
  requests: Amounts;
  limits: Amounts;
  failure?: Failure;
  started?: Date;
}
export interface WorkloadState {
  replicas: number;
  selector: Record<string, string>;
  template: Template;
  revision: number;
  rolling: boolean;
  paused?: boolean;
}
export interface JobState {
  completions: number;
  start: Date;
  end?: Date;
  schedule?: string;
  suspend?: boolean;
  lastSchedule?: Date;
}
export interface Owner {
  kind: string;
  name: string;
  uid: string;
  controller: boolean;
}
/** A reference to an object in a spec, with the API's defaults left out. */
export interface SpecRef {
  group?: string;
  apiVersion?: string;
  kind?: string;
  namespace?: string;
  name: string;
  sectionName?: string;
  port?: number;
}
export interface MetricValue {
  type?: string;
  averageUtilization?: number;
  averageValue?: string;
  value?: string;
}
/** An HPA metric: in its spec with a target, in its status with the current value. */
export interface MetricEntry {
  type: string;
  resource?: { name: string; target?: MetricValue; current?: MetricValue };
  pods?: { metric: { name: string }; target?: MetricValue; current?: MetricValue };
  external?: { metric: { name: string }; target?: MetricValue; current?: MetricValue };
}
export interface Condition {
  type: string;
  status: string;
  reason: string;
}
export interface ManifestSpec {
  [field: string]: unknown;
  hostnames?: string[];
  parentRefs?: SpecRef[];
  rules?: Array<{ name?: string; backendRefs: SpecRef[] }>;
  targetRefs?: SpecRef[];
  scaleTargetRef?: SpecRef;
  minReplicas?: number;
  maxReplicas?: number;
  metrics?: MetricEntry[];
}
export interface ManifestStatus {
  conditions?: Condition[];
  /** Of a policy: one per Gateway. */
  ancestors?: Array<{ controllerName: string; conditions: Condition[] }>;
  currentReplicas?: number;
  desiredReplicas?: number;
  currentMetrics?: MetricEntry[];
}
export interface Obj {
  uid: string;
  kind: string;
  ns: string; // "" for cluster-scoped
  name: string;
  created: Date;
  rv: string;
  labels: Record<string, string>;
  annotations: Record<string, string>;
  owners: Owner[];
  deleting: boolean;
  pod?: PodState;
  wl?: WorkloadState;
  job?: JobState;
  svc?: { type: string; clusterIp: string; externalIp: string; selector: Record<string, string>; ports: string[] };
  node?: { ready: boolean; unschedulable: boolean; roles: string[]; kubelet: string; alloc: Amounts; pressure?: string; ip: string };
  ev?: { type: string; reason: string; message: string; count: number; lastSeen: Date; involvedUid: string; involvedKind: string; involvedName: string; involvedNs: string };
  data?: Record<string, string>;
  secretType?: string;
  pvc?: { phase: string; volume: string; capacity: string; storageClass: string; accessModes: string };
  pv?: { phase: string; claimNs: string; claimName: string; capacity: string; storageClass: string; reclaim: string; accessModes: string };
  cert?: { ready: boolean; secret: string; issuer: string; dnsNames: string[]; message: string };
  /** Flux Kustomization. */
  flux?: { ready: boolean; suspended: boolean; path: string; source: string; revision: string; message: string; lastReconcile: Date };
  ing?: { className: string; hosts: string[]; address: string; service: string };
  /** Kinds that nothing simulates (Gateway API, HPA…): the manifest itself, read as the Backend does. */
  manifest?: { spec: ManifestSpec; status: ManifestStatus };
  nsPhase?: string;
  /** Cached computed-status signature, used to emit MODIFIED for owners when their pods change. */
  statusSig?: string;
}

export type ChangeType = "ADDED" | "MODIFIED" | "DELETED";
export interface Change {
  type: ChangeType;
  obj: Obj;
}
export type Listener = (changes: Change[]) => void;

const DAY = 86_400_000;
export const NOW0 = Date.now();

export function isPodReady(p: Obj): boolean {
  return !!p.pod && !p.deleting && p.pod.phase === "Running" && p.pod.containers.every((c) => c.ready);
}

export interface WorkloadStatus {
  desired: number;
  current: number;
  ready: number;
  updated: number;
  available: number;
  rolling: boolean;
  succeeded: number;
  failed: number;
  active: number;
}

export class World {
  readonly context: string;
  readonly r: () => number;
  readonly objs = new Map<string, Obj>();
  private byKind = new Map<string, Set<Obj>>();
  private byOwnerIdx = new Map<string, Set<Obj>>();
  private byKey = new Map<string, Obj>();
  private byInvolved = new Map<string, Set<Obj>>();
  private listeners = new Set<Listener>();
  private pending = new Map<string, Change>();
  private flushScheduled = false;
  private rvCounter = 100_000;
  private ipCounter = 0;
  private simStarted = false;
  /** Namespaces the random simulation leaves alone (e.g. scale-test, mostly). */
  quietNamespaces = new Set<string>(["scale-test"]);

  constructor(context: string, seed: number) {
    this.context = context;
    this.r = rng(seed);
  }

  // ---------- indexes & lookup ----------

  get(uid: string): Obj | undefined {
    return this.objs.get(uid);
  }
  find(kind: string, ns: string, name: string): Obj | undefined {
    return this.byKey.get(`${kind}/${isNamespaced(kind) ? ns : ""}/${name}`);
  }
  ofKind(kind: string): Iterable<Obj> {
    return this.byKind.get(kind) ?? [];
  }
  countKind(kind: string): number {
    return this.byKind.get(kind)?.size ?? 0;
  }
  ownedBy(uid: string): Obj[] {
    return [...(this.byOwnerIdx.get(uid) ?? [])];
  }
  eventsOf(uid: string): Obj[] {
    return [...(this.byInvolved.get(uid) ?? [])];
  }
  namespaces(): string[] {
    return [...this.ofKind("Namespace")].map((n) => n.name).sort();
  }

  nextRv(): string {
    return String(++this.rvCounter);
  }
  nextIp(): string {
    const n = ++this.ipCounter;
    return `10.42.${(n >> 8) & 255}.${n & 255}`;
  }
  uid(): string {
    return newUid(this.r);
  }

  // ---------- mutation primitives ----------

  add(o: Obj): Obj {
    o.rv = this.nextRv();
    this.objs.set(o.uid, o);
    let s = this.byKind.get(o.kind);
    if (!s) this.byKind.set(o.kind, (s = new Set()));
    s.add(o);
    this.byKey.set(`${o.kind}/${o.ns}/${o.name}`, o);
    for (const ow of o.owners) {
      let os = this.byOwnerIdx.get(ow.uid);
      if (!os) this.byOwnerIdx.set(ow.uid, (os = new Set()));
      os.add(o);
    }
    if (o.ev) {
      let es = this.byInvolved.get(o.ev.involvedUid);
      if (!es) this.byInvolved.set(o.ev.involvedUid, (es = new Set()));
      es.add(o);
    }
    this.queue({ type: "ADDED", obj: o });
    return o;
  }

  touch(o: Obj): void {
    if (!this.objs.has(o.uid)) return;
    o.rv = this.nextRv();
    this.queue({ type: "MODIFIED", obj: o });
  }

  remove(o: Obj): void {
    if (!this.objs.has(o.uid)) return;
    this.objs.delete(o.uid);
    this.byKind.get(o.kind)?.delete(o);
    this.byKey.delete(`${o.kind}/${o.ns}/${o.name}`);
    for (const ow of o.owners) this.byOwnerIdx.get(ow.uid)?.delete(o);
    if (o.ev) this.byInvolved.get(o.ev.involvedUid)?.delete(o);
    o.rv = this.nextRv();
    this.queue({ type: "DELETED", obj: o });
  }

  private queue(c: Change): void {
    if (!this.listeners.size) {
      // Nobody is listening: still keep owner status signatures fresh lazily.
      return;
    }
    const prev = this.pending.get(c.obj.uid);
    if (prev) {
      if (prev.type === "ADDED" && c.type === "MODIFIED") return;
      if (prev.type === "ADDED" && c.type === "DELETED") {
        this.pending.delete(c.obj.uid);
        return;
      }
    }
    this.pending.set(c.obj.uid, c);
    if (!this.flushScheduled) {
      this.flushScheduled = true;
      setTimeout(() => this.flush(), 0);
    }
  }

  private flush(): void {
    this.flushScheduled = false;
    // Owner status follows its pods/replicasets: emit MODIFIED for owners whose computed status changed.
    const seen = new Set<string>();
    const walk = (o: Obj) => {
      for (const ow of o.owners) {
        if (seen.has(ow.uid)) continue;
        seen.add(ow.uid);
        const owner = this.objs.get(ow.uid);
        if (!owner) continue;
        const sig = JSON.stringify(this.workloadStatus(owner));
        if (sig !== owner.statusSig) {
          owner.statusSig = sig;
          owner.rv = this.nextRv();
          if (!this.pending.has(owner.uid)) this.pending.set(owner.uid, { type: "MODIFIED", obj: owner });
        }
        walk(owner);
      }
    };
    for (const c of [...this.pending.values()]) walk(c.obj);
    const changes = [...this.pending.values()];
    this.pending.clear();
    if (!changes.length) return;
    for (const l of [...this.listeners]) l(changes);
  }

  subscribe(l: Listener): () => void {
    this.listeners.add(l);
    this.startSimulation();
    return () => this.listeners.delete(l);
  }

  // ---------- computed status ----------

  workloadStatus(o: Obj): WorkloadStatus {
    const st: WorkloadStatus = { desired: 0, current: 0, ready: 0, updated: 0, available: 0, rolling: false, succeeded: 0, failed: 0, active: 0 };
    const pods = (owner: Obj) => this.ownedBy(owner.uid).filter((p) => p.kind === "Pod");
    switch (o.kind) {
      case "ReplicaSet":
      case "StatefulSet": {
        const ps = pods(o).filter((p) => !p.deleting);
        st.desired = o.wl?.replicas ?? 0;
        st.current = ps.length;
        st.ready = ps.filter(isPodReady).length;
        st.updated = st.current;
        st.available = st.ready;
        st.rolling = !!o.wl?.rolling || st.current !== st.desired;
        break;
      }
      case "DaemonSet": {
        const ps = pods(o).filter((p) => !p.deleting);
        st.desired = this.countKind("Node");
        st.current = ps.length;
        st.ready = ps.filter(isPodReady).length;
        st.updated = st.current;
        st.available = st.ready;
        st.rolling = !!o.wl?.rolling;
        break;
      }
      case "Deployment": {
        const rses = this.ownedBy(o.uid).filter((x) => x.kind === "ReplicaSet");
        const newest = rses.reduce<Obj | undefined>((a, b) => (!a || (b.wl?.revision ?? 0) > (a.wl?.revision ?? 0) ? b : a), undefined);
        st.desired = o.wl?.replicas ?? 0;
        for (const rs of rses) {
          const ps = pods(rs).filter((p) => !p.deleting);
          st.current += ps.length;
          const ready = ps.filter(isPodReady).length;
          st.ready += ready;
          if (rs === newest) st.updated = ps.length;
        }
        st.available = st.ready;
        const oldPods = rses.filter((rs) => rs !== newest).some((rs) => pods(rs).length > 0);
        st.rolling = !!o.wl?.rolling || oldPods || st.updated !== st.desired;
        break;
      }
      case "Job": {
        const ps = pods(o);
        st.desired = o.job?.completions ?? 1;
        st.succeeded = ps.filter((p) => p.pod?.phase === "Succeeded").length;
        st.failed = ps.filter((p) => p.pod?.phase === "Failed" || p.pod?.failure === "crash").length;
        st.active = ps.filter((p) => p.pod?.phase === "Running" || p.pod?.phase === "Pending").length;
        st.ready = st.succeeded;
        break;
      }
      case "CronJob": {
        const jobs = this.ownedBy(o.uid).filter((x) => x.kind === "Job");
        st.active = jobs.filter((j) => this.workloadStatus(j).active > 0).length;
        st.current = jobs.length;
        break;
      }
    }
    return st;
  }

  // ---------- builders ----------

  newPod(owner: Obj | undefined, name: string, ns: string, tpl: Template, opts: { initial?: boolean; ordinal?: number; node?: string; created?: Date } = {}): Obj {
    const failure = tpl.failAt?.[opts.ordinal ?? -1] ?? tpl.failure;
    const node = failure === "pending" ? "" : opts.node ?? this.scheduleNode();
    const pod: PodState = {
      node,
      phase: "Pending",
      ip: "",
      containers: tpl.containers.map((c) => ({ ...c, ready: false, restarts: 0, state: "waiting:ContainerCreating" })),
      volumes: tpl.volumes.map((v) => ({ ...v })),
      requests: { ...tpl.requests },
      limits: { ...tpl.limits },
      failure,
    };
    if (tpl.initContainers) {
      pod.containers.unshift(...tpl.initContainers.map((c) => ({ ...c, ready: true, restarts: 0, state: "terminated:Completed", init: true })));
    }
    const o: Obj = {
      uid: this.uid(),
      kind: "Pod",
      ns,
      name,
      created: opts.created ?? new Date(),
      rv: "",
      labels: { ...tpl.labels },
      annotations: {},
      owners: owner ? [{ kind: owner.kind, name: owner.name, uid: owner.uid, controller: true }] : [],
      deleting: false,
      pod,
    };
    if (owner?.kind === "ReplicaSet") o.labels["pod-template-hash"] = owner.labels["pod-template-hash"] ?? "";
    if (opts.initial) {
      this.settlePod(o, true);
      this.add(o);
    } else {
      if (!node) pod.containers.forEach((c) => (c.state = "waiting:Pending"));
      this.add(o);
      if (failure !== "pending") this.runLifecycle(o);
      this.event(o, "Normal", "Scheduled", node ? `Successfully assigned ${ns}/${name} to ${node}` : "0/3 nodes are available: 3 Insufficient memory.");
    }
    return o;
  }

  /** Put a pod into its final state for its failure mode. */
  private settlePod(o: Obj, initial: boolean): void {
    const p = o.pod!;
    const r = this.r;
    if (p.failure !== "pending") p.ip = this.nextIp();
    p.started = initial ? new Date(o.created.getTime() + 20_000) : new Date();
    for (const c of p.containers) {
      if (c.init) continue;
      switch (p.failure) {
        case "pending":
          p.phase = "Pending";
          c.state = "waiting:Pending";
          c.ready = false;
          break;
        case "crash":
          p.phase = "Running";
          c.state = c === p.containers[p.containers.length - 1] || p.containers.length === 1 ? "waiting:CrashLoopBackOff" : "running";
          c.ready = c.state === "running";
          c.restarts = c.ready ? 0 : initial ? 20 + Math.floor(r() * 200) : 1;
          break;
        case "oom":
          p.phase = "Running";
          c.state = "terminated:OOMKilled";
          c.ready = false;
          c.restarts = initial ? 7 : 1;
          break;
        case "imagepull":
          p.phase = "Pending";
          c.state = "waiting:ImagePullBackOff";
          c.ready = false;
          break;
        case "complete":
          p.phase = "Succeeded";
          c.state = "terminated:Completed";
          c.ready = false;
          break;
        case "fail":
          p.phase = "Failed";
          c.state = "terminated:Error";
          c.ready = false;
          break;
        default:
          p.phase = "Running";
          c.state = "running";
          c.ready = true;
          c.restarts = initial && r() < 0.15 ? Math.floor(r() * 4) : 0;
          if (initial && r() < 0.03) c.restarts = 6 + Math.floor(r() * 5); // a few "flappy" pods → WARNING
      }
    }
  }

  /** Pending → ContainerCreating → final state, over a few seconds. */
  private runLifecycle(o: Obj): void {
    const r = this.r;
    setTimeout(() => {
      if (!this.objs.has(o.uid) || o.deleting) return;
      o.pod!.containers.forEach((c) => !c.init && (c.state = "waiting:ContainerCreating"));
      this.event(o, "Normal", "Pulling", `Pulling image "${o.pod!.containers[o.pod!.containers.length - 1].image}"`);
      this.touch(o);
      setTimeout(() => {
        if (!this.objs.has(o.uid) || o.deleting) return;
        this.settlePod(o, false);
        if (o.pod!.failure === "imagepull") {
          this.event(o, "Warning", "Failed", `Failed to pull image "${o.pod!.containers[0].image}": not found`);
        } else {
          this.event(o, "Normal", "Started", `Started container ${o.pod!.containers[o.pod!.containers.length - 1].name}`);
        }
        this.touch(o);
      }, 1000 + r() * 1500);
    }, 600 + r() * 900);
  }

  private nodeCursor = 0;
  scheduleNode(): string {
    const nodes = [...this.ofKind("Node")].filter((n) => n.node?.ready && !n.node.unschedulable);
    if (!nodes.length) return "";
    return nodes[this.nodeCursor++ % nodes.length].name;
  }

  event(involved: Obj, type: string, reason: string, message: string, opts: { count?: number; ago?: number } = {}): Obj {
    const existing = this.eventsOf(involved.uid).find((e) => e.ev!.reason === reason && e.ev!.message === message);
    const lastSeen = new Date(Date.now() - (opts.ago ?? 0));
    if (existing) {
      existing.ev!.count += opts.count ?? 1;
      existing.ev!.lastSeen = lastSeen;
      this.touch(existing);
      return existing;
    }
    const o = this.add({
      uid: this.uid(),
      kind: "Event",
      ns: involved.ns || "default",
      name: `${involved.name}.${Math.floor(this.r() * 2 ** 48).toString(16).padStart(12, "0")}`,
      // A repeated event started a while before its last occurrence (its first seen).
      created: new Date(lastSeen.getTime() - Math.min(Math.max((opts.count ?? 1) - 1, 0) * 30_000, 50 * 60_000)),
      rv: "",
      labels: {},
      annotations: {},
      owners: [],
      deleting: false,
      ev: { type, reason, message, count: opts.count ?? 1, lastSeen, involvedUid: involved.uid, involvedKind: involved.kind, involvedName: involved.name, involvedNs: involved.ns },
    });
    this.pruneEvents();
    return o;
  }

  private pruneEvents(): void {
    const n = this.countKind("Event");
    if (n <= 300) return;
    const evs = [...this.ofKind("Event")].sort((a, b) => a.ev!.lastSeen.getTime() - b.ev!.lastSeen.getTime());
    for (const e of evs.slice(0, n - 300)) this.remove(e);
  }

  // ---------- operations ----------

  /** Foreground delete: children first, then the object after ~1.5s. */
  deleteObj(o: Obj, onGone?: () => void): void {
    if (o.deleting) return;
    o.deleting = true;
    if (o.kind === "Pod") {
      o.pod!.containers.forEach((c) => (c.ready = false));
      this.event(o, "Normal", "Killing", `Stopping container ${o.pod!.containers[o.pod!.containers.length - 1].name}`);
    }
    this.touch(o);
    for (const child of this.ownedBy(o.uid)) this.deleteObj(child);
    setTimeout(() => {
      this.remove(o);
      onGone?.();
      if (o.kind === "Pod") {
        for (const ev of this.eventsOf(o.uid)) setTimeout(() => this.remove(ev), 30_000);
        const ow = o.owners[0] && this.get(o.owners[0].uid);
        if (ow && !ow.deleting) this.reconcile(ow);
      }
    }, 1200 + this.r() * 600);
  }

  /** Bring a pod controller's pods to its desired count. */
  reconcile(owner: Obj): void {
    if (!owner.wl || owner.deleting) return;
    const pods = this.ownedBy(owner.uid).filter((p) => p.kind === "Pod" && !p.deleting);
    const tpl = owner.wl.template;
    if (owner.kind === "ReplicaSet") {
      const want = owner.wl.replicas;
      for (let i = pods.length; i < want; i++) {
        this.newPod(owner, `${owner.name}-${suffix(this.r, 5)}`, owner.ns, tpl);
        this.event(owner, "Normal", "SuccessfulCreate", `Created pod: ${owner.name}-…`);
      }
      if (pods.length > want) {
        const extra = pods.sort((a, b) => b.created.getTime() - a.created.getTime()).slice(0, pods.length - want);
        for (const p of extra) this.deleteObj(p);
      }
    } else if (owner.kind === "StatefulSet") {
      const want = owner.wl.replicas;
      const names = new Set(pods.map((p) => p.name));
      const allNames = new Set(this.ownedBy(owner.uid).map((p) => p.name));
      for (let i = 0; i < want; i++) {
        const name = `${owner.name}-${i}`;
        if (!names.has(name) && !allNames.has(name)) this.newPod(owner, name, owner.ns, tpl, { ordinal: i });
      }
      for (const p of pods) {
        const ord = Number(p.name.slice(owner.name.length + 1));
        if (ord >= want) this.deleteObj(p);
      }
    } else if (owner.kind === "DaemonSet") {
      const onNode = new Set(this.ownedBy(owner.uid).map((p) => p.pod?.node));
      for (const n of this.ofKind("Node")) {
        if (!onNode.has(n.name)) this.newPod(owner, `${owner.name}-${suffix(this.r, 5)}`, owner.ns, tpl, { node: n.name });
      }
    }
  }

  scale(o: Obj, replicas: number): void {
    if (!o.wl) return;
    o.wl.replicas = replicas;
    this.touch(o);
    if (o.kind === "Deployment") {
      const rses = this.ownedBy(o.uid).filter((x) => x.kind === "ReplicaSet");
      const newest = rses.reduce((a, b) => ((b.wl?.revision ?? 0) > (a.wl?.revision ?? 0) ? b : a));
      this.event(o, "Normal", "ScalingReplicaSet", `Scaled ${replicas > newest.wl!.replicas ? "up" : "down"} replica set ${newest.name} to ${replicas}`);
      newest.wl!.replicas = replicas;
      this.touch(newest);
      this.reconcile(newest);
    } else {
      this.reconcile(o);
    }
  }

  restart(o: Obj): void {
    if (!o.wl) return;
    const now = new Date();
    o.wl.template.labels = { ...o.wl.template.labels };
    o.annotations["kubectl.kubernetes.io/restartedAt"] = now.toISOString().replace(/\.\d+Z$/, "Z");
    this.rollout(o, now);
  }

  /** A workload's rollout revisions, newest first (`kubectl rollout history`). */
  revisions(o: Obj): Array<{ revision: number; name: string; created: Date; template: Template; replicas: number; current: boolean }> {
    if (!o.wl) return [];
    if (o.kind !== "Deployment") return [{ revision: o.wl.revision, name: `${o.name}-${o.wl.revision}`, created: o.created, template: o.wl.template, replicas: o.wl.replicas, current: true }];
    const rses = this.ownedBy(o.uid).filter((x) => x.kind === "ReplicaSet" && x.wl);
    const newest = Math.max(...rses.map((x) => x.wl!.revision));
    return rses
      .map((rs) => ({ revision: rs.wl!.revision, name: rs.name, created: rs.created, template: rs.wl!.template, replicas: rs.wl!.replicas, current: rs.wl!.revision === newest }))
      .sort((a, b) => b.revision - a.revision);
  }

  /** Rolls a workload back to a revision's pod template (`kubectl rollout undo`): a new rollout. */
  rollback(o: Obj, template: Template): void {
    if (!o.wl) return;
    const labels = { ...template.labels };
    delete labels["pod-template-hash"];
    o.wl.template = { ...template, labels };
    this.rollout(o, new Date());
  }

  private rollout(o: Obj, now: Date): void {
    if (!o.wl) return;
    o.wl.rolling = true;
    this.touch(o);
    if (o.kind === "Deployment") {
      const rses = this.ownedBy(o.uid).filter((x) => x.kind === "ReplicaSet");
      const revision = Math.max(...rses.map((x) => x.wl?.revision ?? 0)) + 1;
      o.annotations["deployment.kubernetes.io/revision"] = String(revision);
      const rs = this.newReplicaSet(o, revision, 0, now);
      this.event(o, "Normal", "ScalingReplicaSet", `Scaled up replica set ${rs.name} to 1`);
      const step = () => {
        if (!this.objs.has(o.uid) || o.deleting) return;
        const desired = o.wl!.replicas;
        if (rs.wl!.replicas < desired) {
          rs.wl!.replicas++;
          this.touch(rs);
          this.reconcile(rs);
        }
        const olds = this.ownedBy(o.uid).filter((x) => x.kind === "ReplicaSet" && x !== rs);
        let pendingOld = false;
        for (const old of olds) {
          if (old.wl!.replicas > 0) {
            old.wl!.replicas--;
            this.touch(old);
            this.reconcile(old);
            if (old.wl!.replicas === 0) this.event(o, "Normal", "ScalingReplicaSet", `Scaled down replica set ${old.name} to 0`);
            pendingOld = true;
            break;
          }
        }
        if (rs.wl!.replicas < desired || pendingOld) setTimeout(step, 1500);
        else
          setTimeout(() => {
            o.wl!.rolling = false;
            this.touch(o);
          }, 2500);
      };
      setTimeout(step, 300);
    } else {
      const pods = this.ownedBy(o.uid).filter((p) => p.kind === "Pod");
      let i = 0;
      const step = () => {
        const p = pods[i++];
        if (!p) {
          setTimeout(() => {
            o.wl!.rolling = false;
            this.touch(o);
          }, 2500);
          return;
        }
        this.deleteObj(p);
        setTimeout(step, 2500);
      };
      step();
    }
  }

  newReplicaSet(dep: Obj, revision: number, replicas: number, created: Date, tplOverride?: Partial<Template>): Obj {
    const hash = suffix(this.r, 10);
    const tpl: Template = { ...dep.wl!.template, ...tplOverride, labels: { ...dep.wl!.template.labels, "pod-template-hash": hash } };
    return this.add({
      uid: this.uid(),
      kind: "ReplicaSet",
      ns: dep.ns,
      name: `${dep.name}-${hash}`,
      created,
      rv: "",
      labels: { ...tpl.labels },
      annotations: { "deployment.kubernetes.io/revision": String(revision) },
      owners: [{ kind: "Deployment", name: dep.name, uid: dep.uid, controller: true }],
      deleting: false,
      wl: { replicas, selector: { ...dep.wl!.selector, "pod-template-hash": hash }, template: tpl, revision, rolling: false },
    });
  }

  // ---------- simulation ----------

  private startSimulation(): void {
    if (this.simStarted) return;
    this.simStarted = true;
    const loop = () => {
      if (this.listeners.size) this.tick();
      setTimeout(loop, 1500 + this.r() * 1500);
    };
    setTimeout(loop, 1500);
  }

  private tick(): void {
    const r = this.r;
    const pods = [...this.ofKind("Pod")];
    const loud = pods.filter((p) => !this.quietNamespaces.has(p.ns) && !p.deleting);

    // Crashlooping pods restart again.
    const crashers = loud.filter((p) => p.pod?.failure === "crash" || p.pod?.failure === "oom");
    if (crashers.length && r() < 0.7) {
      const p = pick(r, crashers);
      const c = p.pod!.containers.find((x) => !x.ready && !x.init);
      if (c) {
        c.restarts++;
        this.touch(p);
        this.event(p, "Warning", "BackOff", `Back-off restarting failed container ${c.name} in pod ${p.name}`);
      }
    }

    // A healthy RS-owned pod gets evicted / replaced.
    if (r() < 0.12) {
      const cands = loud.filter((p) => p.owners[0]?.kind === "ReplicaSet" && isPodReady(p) && p.ns !== "kube-system");
      if (cands.length) this.deleteObj(pick(r, cands));
    }

    // Readiness flaps on a random pod.
    if (r() < 0.25) {
      const cands = loud.filter((p) => isPodReady(p) && !p.pod?.failure);
      if (cands.length) {
        const p = pick(r, cands);
        const c = p.pod!.containers[p.pod!.containers.length - 1];
        c.ready = false;
        this.touch(p);
        this.event(p, "Warning", "Unhealthy", `Readiness probe failed: HTTP probe failed with statuscode: 503`);
        setTimeout(() => {
          if (!this.objs.has(p.uid) || p.deleting) return;
          c.ready = true;
          this.touch(p);
        }, 2000 + r() * 3000);
      }
    }

    // Background chatter.
    if (r() < 0.5 && loud.length) {
      const p = pick(r, loud);
      const c = p.pod!.containers[p.pod!.containers.length - 1];
      if (r() < 0.5) this.event(p, "Normal", "Pulled", `Container image "${c.image}" already present on machine`);
      else this.event(p, "Normal", "Started", `Started container ${c.name}`);
    }

    // A little churn in the big namespace so live highlight shows up there too.
    if (this.quietNamespaces.has("scale-test") && r() < 0.5) {
      const big = pods.filter((p) => p.ns === "scale-test");
      for (let i = 0; i < 3 && big.length; i++) {
        const p = pick(r, big);
        p.pod!.containers[0].restarts++;
        this.touch(p);
      }
    }
  }
}

export function daysAgo(d: number, jitter = 0, r?: () => number): Date {
  return new Date(NOW0 - d * DAY - (r ? r() * jitter * DAY : 0));
}
