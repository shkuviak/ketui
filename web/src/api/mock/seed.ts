// Builds the initial fake cluster of each Context.
import { daysAgo, type Amounts, type ContainerSpec, type Failure, type ManifestSpec, type ManifestStatus, type Obj, type Template, type Vol, World } from "./world";
import { hashString, suffix } from "./util";

const MI = 1024 * 1024;
const GI = 1024 * MI;

interface AppOpts {
  replicas: number;
  containers: ContainerSpec[];
  initContainers?: ContainerSpec[];
  volumes?: Vol[];
  failure?: Failure;
  failAt?: Record<number, Failure>;
  ageDays?: number;
  requests?: Amounts;
  limits?: Amounts;
  labels?: Record<string, string>;
  /** Deployment only: a second, newer ReplicaSet mid-rollout with this many pods and this template change. */
  rollout?: { pods: number; image?: string; failure?: Failure };
  /** Leave the per-pod events out (for very large workloads). */
  quiet?: boolean;
}

class Builder {
  readonly w: World;
  constructor(w: World) {
    this.w = w;
  }

  private meta(kind: string, ns: string, name: string, created: Date, labels: Record<string, string> = {}): Obj {
    return { uid: this.w.uid(), kind, ns, name, created, rv: "", labels, annotations: {}, owners: [], deleting: false };
  }

  namespace(name: string, ageDays: number): Obj {
    const o = this.meta("Namespace", "", name, daysAgo(ageDays), { "kubernetes.io/metadata.name": name });
    o.nsPhase = "Active";
    return this.w.add(o);
  }

  node(name: string, opts: { roles: string[]; ready?: boolean; pressure?: string; cpu: number; memGi: number; ageDays: number; ip: string }): Obj {
    const o = this.meta("Node", "", name, daysAgo(opts.ageDays), {
      "kubernetes.io/hostname": name,
      "kubernetes.io/os": "linux",
      "node.kubernetes.io/instance-type": opts.cpu >= 16 ? "m6i.4xlarge" : "m6i.xlarge",
      ...Object.fromEntries(opts.roles.map((r) => [`node-role.kubernetes.io/${r}`, ""])),
    });
    o.node = {
      ready: opts.ready ?? true,
      unschedulable: false,
      roles: opts.roles,
      kubelet: "v1.31.4",
      alloc: { cpu: opts.cpu * 1000, mem: opts.memGi * GI },
      pressure: opts.pressure,
      ip: opts.ip,
    };
    this.w.add(o);
    if (!o.node.ready) this.w.event(o, "Warning", "NodeNotReady", `Node ${name} status is now: NodeNotReady`, { ago: 600_000 });
    if (o.node.pressure) this.w.event(o, "Warning", o.node.pressure, `Node ${name} status is now: Node${o.node.pressure}`, { ago: 900_000, count: 4 });
    return o;
  }

  private template(app: string, o: AppOpts): Template {
    return {
      labels: { app, "app.kubernetes.io/name": app, ...o.labels },
      containers: o.containers,
      initContainers: o.initContainers,
      volumes: o.volumes ?? [],
      requests: o.requests ?? { cpu: 100, mem: 128 * MI },
      limits: o.limits ?? { cpu: 500, mem: 512 * MI },
      failure: o.failure,
      failAt: o.failAt,
    };
  }

  private podEvents(p: Obj, quiet?: boolean): void {
    if (quiet) return;
    const w = this.w;
    const pod = p.pod!;
    const main = pod.containers[pod.containers.length - 1];
    const ago = Date.now() - p.created.getTime();
    switch (pod.failure) {
      case "crash":
        w.event(p, "Warning", "BackOff", `Back-off restarting failed container ${main.name} in pod ${p.name}`, { count: main.restarts * 4, ago: 30_000 });
        break;
      case "oom":
        w.event(p, "Warning", "OOMKilling", `Memory cgroup out of memory: Killed process 4127 (${main.name})`, { count: main.restarts, ago: 120_000 });
        w.event(p, "Warning", "BackOff", `Back-off restarting failed container ${main.name} in pod ${p.name}`, { count: main.restarts * 3, ago: 60_000 });
        break;
      case "imagepull":
        w.event(p, "Warning", "Failed", `Failed to pull image "${main.image}": rpc error: code = NotFound desc = failed to resolve reference "${main.image}": not found`, { count: 12, ago: 45_000 });
        w.event(p, "Warning", "BackOff", `Back-off pulling image "${main.image}"`, { count: 40, ago: 20_000 });
        break;
      case "pending":
        w.event(p, "Warning", "FailedScheduling", `0/${w.countKind("Node")} nodes are available: ${w.countKind("Node")} Insufficient memory. preemption: 0/${w.countKind("Node")} nodes are available: ${w.countKind("Node")} No preemption victims found for incoming pod.`, { count: 18, ago: 50_000 });
        break;
      default:
        if (ago < 7 * 86_400_000) {
          w.event(p, "Normal", "Scheduled", `Successfully assigned ${p.ns}/${p.name} to ${pod.node}`, { ago });
          w.event(p, "Normal", "Pulled", `Container image "${main.image}" already present on machine`, { ago: ago - 2000 });
          w.event(p, "Normal", "Started", `Started container ${main.name}`, { ago: ago - 3000 });
        }
    }
  }

  deployment(ns: string, name: string, o: AppOpts): Obj {
    const w = this.w;
    const created = daysAgo(o.ageDays ?? 12, 0);
    const tpl = this.template(name, o);
    const dep = this.meta("Deployment", ns, name, created, { app: name, "app.kubernetes.io/name": name, ...o.labels });
    dep.annotations["deployment.kubernetes.io/revision"] = o.rollout ? "4" : "3";
    dep.wl = { replicas: o.replicas, selector: { app: name }, template: tpl, revision: 3, rolling: !!o.rollout };
    w.add(dep);
    const rsCreated = new Date(created.getTime() + 3600_000 * 24 * Math.max(0, (o.ageDays ?? 12) - 2));
    // Revision 2 ran the previous image: something to roll back to (rollout history).
    w.newReplicaSet(dep, 2, 0, new Date(created.getTime() + 3600_000), { containers: tpl.containers.map((c, i) => (i === 0 ? { ...c, image: previousTag(c.image) } : c)) });
    const rs = w.newReplicaSet(dep, 3, o.rollout ? o.replicas - o.rollout.pods : o.replicas, rsCreated);
    for (let i = 0; i < rs.wl!.replicas; i++) {
      const p = w.newPod(rs, `${rs.name}-${suffix(w.r, 5)}`, ns, rs.wl!.template, { initial: true, ordinal: i, created: new Date(rsCreated.getTime() + w.r() * (Date.now() - rsCreated.getTime()) * (o.quiet ? 0.1 : 0.9)) });
      this.podEvents(p, o.quiet);
    }
    if (o.rollout) {
      const img = o.rollout.image;
      const containers = img ? tpl.containers.map((c, i) => (i === 0 ? { ...c, image: img } : c)) : tpl.containers;
      const nrs = w.newReplicaSet(dep, 4, o.rollout.pods, daysAgo(0.01), { containers, failure: o.rollout.failure, failAt: undefined });
      if (img) dep.wl.template = { ...dep.wl.template, containers };
      for (let i = 0; i < o.rollout.pods; i++) {
        const p = w.newPod(nrs, `${nrs.name}-${suffix(w.r, 5)}`, ns, nrs.wl!.template, { initial: true, created: daysAgo(0.01) });
        this.podEvents(p);
      }
      w.event(dep, "Normal", "ScalingReplicaSet", `Scaled up replica set ${nrs.name} to ${o.rollout.pods}`, { ago: 840_000 });
    }
    w.event(dep, "Normal", "ScalingReplicaSet", `Scaled up replica set ${rs.name} to ${o.replicas}`, { ago: Date.now() - rsCreated.getTime() });
    return dep;
  }

  statefulset(ns: string, name: string, o: AppOpts & { storage?: string }): Obj {
    const w = this.w;
    const created = daysAgo(o.ageDays ?? 30);
    const tpl = this.template(name, o);
    const sts = this.meta("StatefulSet", ns, name, created, { app: name, "app.kubernetes.io/name": name });
    sts.wl = { replicas: o.replicas, selector: { app: name }, template: tpl, revision: 1, rolling: false };
    w.add(sts);
    for (let i = 0; i < o.replicas; i++) {
      const pvcName = `data-${name}-${i}`;
      if (o.storage) this.pvc(ns, pvcName, o.storage, "Bound", o.ageDays ?? 30);
      const podTpl: Template = o.storage ? { ...tpl, volumes: [...tpl.volumes, { kind: "PersistentVolumeClaim", name: pvcName }] } : tpl;
      const p = w.newPod(sts, `${name}-${i}`, ns, podTpl, { initial: true, ordinal: i, created: daysAgo((o.ageDays ?? 30) * 0.3, 1, w.r) });
      this.podEvents(p);
    }
    return sts;
  }

  daemonset(ns: string, name: string, o: AppOpts): Obj {
    const w = this.w;
    const created = daysAgo(o.ageDays ?? 60);
    const tpl = this.template(name, o);
    const ds = this.meta("DaemonSet", ns, name, created, { app: name, "app.kubernetes.io/name": name });
    ds.wl = { replicas: 0, selector: { app: name }, template: tpl, revision: 1, rolling: false };
    w.add(ds);
    let i = 0;
    for (const n of [...w.ofKind("Node")]) {
      const p = w.newPod(ds, `${name}-${suffix(w.r, 5)}`, ns, tpl, { initial: true, node: n.name, ordinal: i++, created: daysAgo((o.ageDays ?? 60) * 0.5, 2, w.r) });
      if (!n.node!.ready) {
        p.pod!.containers.forEach((c) => (c.ready = false));
      }
    }
    return ds;
  }

  cronjob(ns: string, name: string, schedule: string, o: AppOpts & { history: Failure[] }): Obj {
    const w = this.w;
    const cj = this.meta("CronJob", ns, name, daysAgo(o.ageDays ?? 40), { app: name });
    const tpl = this.template(name, o);
    cj.wl = { replicas: 1, selector: { app: name }, template: tpl, revision: 1, rolling: false };
    cj.job = { completions: 1, start: cj.created, schedule, suspend: false, lastSchedule: daysAgo(0.02) };
    w.add(cj);
    o.history.forEach((f, i) => {
      const start = daysAgo((o.history.length - i) * 0.25);
      const jobName = `${name}-${Math.floor(start.getTime() / 60000)}`;
      const job = this.meta("Job", ns, jobName, start, { app: name, "batch.kubernetes.io/job-name": jobName });
      job.owners = [{ kind: "CronJob", name, uid: cj.uid, controller: true }];
      job.job = { completions: 1, start, end: f === "complete" ? new Date(start.getTime() + 47_000 + w.r() * 60_000) : undefined };
      job.wl = { replicas: 1, selector: { "batch.kubernetes.io/job-name": jobName }, template: { ...tpl, failure: f }, revision: 1, rolling: false };
      w.add(job);
      const p = w.newPod(job, `${jobName}-${suffix(w.r, 5)}`, ns, { ...tpl, failure: f, labels: { ...tpl.labels, "batch.kubernetes.io/job-name": jobName } }, { initial: true, created: start });
      if (f === "fail") w.event(job, "Warning", "BackoffLimitExceeded", "Job has reached the specified backoff limit", { ago: Date.now() - start.getTime() - 90_000 });
      else if (f === "complete") w.event(job, "Normal", "Completed", "Job completed", { ago: Date.now() - start.getTime() - 50_000 });
      void p;
    });
    return cj;
  }

  service(ns: string, name: string, selector: Record<string, string>, ports: string[], type = "ClusterIP", ageDays = 40): Obj {
    const o = this.meta("Service", ns, name, daysAgo(ageDays), { app: name });
    const h = hashString(ns + name);
    o.svc = {
      type,
      clusterIp: name === "kubernetes" ? "10.96.0.1" : `10.96.${(h >> 8) & 255}.${h & 255}`,
      externalIp: type === "LoadBalancer" ? `34.${(h >> 16) & 255}.${(h >> 8) & 255}.${h & 255}` : "",
      selector,
      ports,
    };
    return this.w.add(o);
  }

  configmap(ns: string, name: string, data: Record<string, string>, ageDays = 20): Obj {
    const o = this.meta("ConfigMap", ns, name, daysAgo(ageDays));
    o.data = data;
    return this.w.add(o);
  }

  secret(ns: string, name: string, data: Record<string, string>, type = "Opaque", ageDays = 20): Obj {
    const o = this.meta("Secret", ns, name, daysAgo(ageDays));
    o.data = data;
    o.secretType = type;
    return this.w.add(o);
  }

  pvc(ns: string, name: string, capacity: string, phase: string, ageDays: number): Obj {
    const w = this.w;
    const o = this.meta("PersistentVolumeClaim", ns, name, daysAgo(ageDays));
    const pvName = phase === "Bound" ? `pvc-${w.uid()}` : "";
    o.pvc = { phase, volume: pvName, capacity, storageClass: "gp3", accessModes: "RWO" };
    w.add(o);
    if (pvName) {
      const pv = this.meta("PersistentVolume", "", pvName, daysAgo(ageDays));
      pv.pv = { phase: "Bound", claimNs: ns, claimName: name, capacity, storageClass: "gp3", reclaim: "Delete", accessModes: "RWO" };
      w.add(pv);
    } else {
      w.event(o, "Normal", "WaitForFirstConsumer", "waiting for first consumer to be created before binding", { count: 9 });
    }
    return o;
  }

  kustomization(ns: string, name: string, path: string, ready: boolean, opts: { suspended?: boolean; ageDays?: number } = {}): Obj {
    const o = this.meta("Kustomization", ns, name, daysAgo(opts.ageDays ?? 40), { "kustomize.toolkit.fluxcd.io/name": name });
    const revision = "main@sha1:4f9c2e17a0b3d5c8e1f2a7b6c9d0e3f4a5b6c7d8";
    o.flux = {
      ready,
      suspended: !!opts.suspended,
      path,
      source: "flux-system",
      revision,
      message: ready ? `Applied revision: ${revision}` : `kustomize build failed: accumulating resources from '${path}': no such file or directory`,
      lastReconcile: new Date(Date.now() - 4 * 60_000),
    };
    this.w.add(o);
    if (!ready) this.w.event(o, "Warning", "BuildFailed", o.flux.message, { count: 6 });
    return o;
  }

  certificate(ns: string, name: string, secret: string, issuer: string, ready: boolean, dnsNames: string[]): Obj {
    const o = this.meta("Certificate", ns, name, daysAgo(25));
    o.cert = {
      ready,
      secret,
      issuer,
      dnsNames,
      message: ready ? "Certificate is up to date and has not expired" : "Issuing certificate as Secret does not exist",
    };
    this.w.add(o);
    if (!ready) this.w.event(o, "Warning", "Failed", `The certificate request has failed to complete and will be retried: ACME order failed for ${dnsNames[0]}`, { count: 3 });
    // A custom resource owning a core kind and a CR of its own group (technical-specs §6.4 `owned`):
    // the issued Secret (cert-manager's --enable-certificate-owner-ref) and the CertificateRequest.
    const owner = { kind: "Certificate", name, uid: o.uid, controller: true };
    const s = this.w.find("Secret", ns, secret);
    if (s) {
      this.w.remove(s); // re-index under its new owner
      s.owners = [owner];
      this.w.add(s);
    }
    const req = this.meta("CertificateRequest", ns, `${name}-1`, daysAgo(25), { "cert-manager.io/certificate-name": name });
    req.owners = [owner];
    req.cert = { ...o.cert };
    this.w.add(req);
    return o;
  }

  ingress(ns: string, name: string, hosts: string[], service: string): Obj {
    const o = this.meta("Ingress", ns, name, daysAgo(30));
    o.ing = { className: "nginx", hosts, address: "34.120.18.7", service };
    return this.w.add(o);
  }

  /** A Gateway API object or one of its policies. `reason`: why it isn't simply accepted. */
  gateway(kind: string, ns: string, name: string, spec: ManifestSpec, reason?: "Overridden" | "Conflicted"): Obj {
    const o = this.meta(kind, ns, name, daysAgo(12));
    const ok = kind === "Gateway" ? "Programmed" : "Accepted";
    const conditions = [{ type: ok, status: reason === "Conflicted" ? "False" : "True", reason: reason === "Conflicted" ? reason : ok }];
    if (reason === "Overridden") conditions.push({ type: "Overridden", status: "True", reason });
    const status = spec.targetRefs ? { ancestors: [{ controllerName: "gateway.envoyproxy.io/gatewayclass-controller", conditions }] } : kind === "Gateway" ? { conditions } : {};
    o.manifest = { spec, status };
    return this.w.add(o);
  }

  /** An HPA on CPU usage. `limited`: it wants more than its maximum; `failure`: why it can't scale. */
  hpa(ns: string, name: string, [min, max]: [number, number], [current, desired]: [number, number], cpu: number | undefined, opts: { limited?: boolean; failure?: string } = {}): Obj {
    const o = this.meta("HorizontalPodAutoscaler", ns, name, daysAgo(12));
    const resource = { name: "cpu" };
    const status: ManifestStatus = {
      currentReplicas: current,
      desiredReplicas: desired,
      currentMetrics: cpu === undefined ? [{ type: "" }] : [{ type: "Resource", resource: { ...resource, current: { averageUtilization: cpu } } }],
      conditions: [
        { type: "AbleToScale", status: "True", reason: "ReadyForNewScale" },
        { type: "ScalingActive", status: opts.failure ? "False" : "True", reason: opts.failure ?? "ValidMetricFound" },
        { type: "ScalingLimited", status: opts.limited ? "True" : "False", reason: opts.limited ? "TooManyReplicas" : "DesiredWithinRange" },
      ],
    };
    o.manifest = {
      spec: {
        scaleTargetRef: { apiVersion: "apps/v1", kind: "Deployment", name },
        minReplicas: min,
        maxReplicas: max,
        metrics: [{ type: "Resource", resource: { ...resource, target: { type: "Utilization", averageUtilization: 80 } } }],
      },
      status,
    };
    this.w.add(o);
    if (opts.failure) this.w.event(o, "Warning", opts.failure, "failed to get cpu utilization: unable to get metrics for resource cpu: no metrics returned from resource metrics API", { count: 14 });
    return o;
  }
}

const img = (repo: string, tag: string) => `ghcr.io/acme/${repo}:${tag}`;

interface Profile {
  seed: number;
  /** Replica multiplier for user workloads. */
  scale: number;
  nodes: { name: string; roles: string[]; ready?: boolean; pressure?: string; cpu: number; memGi: number }[];
  extraNamespaces?: string[];
  scaleTest?: boolean;
  troubled: boolean;
}

function buildStandard(w: World, p: Profile): void {
  const b = new Builder(w);
  const nss = ["default", "kube-system", "payments", "checkout", "monitoring", "shared", "cert-manager", ...(p.extraNamespaces ?? [])];
  nss.forEach((n, i) => b.namespace(n, 200 - i * 7));
  b.namespace("flux-system", 160);
  p.nodes.forEach((n, i) => b.node(n.name, { ...n, ageDays: 120 - i * 9, ip: `10.0.${1 + (i >> 4)}.${10 + i}` }));
  const S = (n: number) => Math.max(1, Math.round(n * p.scale));
  const t = p.troubled;

  // --- flux-system (Flux Kustomizations: custom commands demo, US-7.8) ---
  b.kustomization("flux-system", "flux-system", "./clusters/main", true, { ageDays: 160 });
  b.kustomization("flux-system", "infrastructure", "./infrastructure", true, { ageDays: 120 });
  b.kustomization("flux-system", "apps", "./apps/main", !t, { ageDays: 90 });
  b.kustomization("flux-system", "monitoring", "./monitoring", true, { suspended: true, ageDays: 60 });

  // --- shared ---
  b.configmap("shared", "ca-bundle", { "ca.crt": "-----BEGIN CERTIFICATE-----\nMIIDdzCCAl+gAwIBAgIEAgAAuTANBgkqhkiG9w0BAQUFADBaMQswCQYDVQQGEwJJ\n-----END CERTIFICATE-----\n" }, 90);
  b.configmap("shared", "feature-flags", { "flags.yaml": "newCheckout: true\nfastLedger: false\n" }, 15);

  // --- payments ---
  b.configmap("payments", "api-config", { "LOG_LEVEL": "info", "DB_HOST": "ledger.payments.svc", "PORT": "8080", "config.yaml": "server:\n  port: 8080\n  readTimeout: 5s\nfeatures:\n  refunds: true\n" }, 9);
  b.configmap("payments", "worker-config", { QUEUE: "payments-jobs", CONCURRENCY: "8" }, 9);
  b.configmap("payments", "kube-root-ca.crt", { "ca.crt": "-----BEGIN CERTIFICATE-----\n…\n-----END CERTIFICATE-----\n" }, 200);
  b.secret("payments", "api-secrets", { DATABASE_URL: "postgres://api:s3cr3t@ledger:5432/payments", STRIPE_KEY: "sk_test_51Hx…" });
  b.secret("payments", "api-tls", { "tls.crt": "LS0tLS1CRUdJTi…", "tls.key": "LS0tLS1CRUdJTi…" }, "kubernetes.io/tls");
  b.secret("payments", "regcred", { ".dockerconfigjson": '{"auths":{"ghcr.io":{}}}' }, "kubernetes.io/dockerconfigjson", 150);
  b.deployment("payments", "api", {
    replicas: S(3),
    containers: [{ name: "api", image: img("payments-api", "v2.14.1") }, { name: "envoy", image: "envoyproxy/envoy:v1.31.2" }],
    volumes: [{ kind: "ConfigMap", name: "api-config" }, { kind: "Secret", name: "api-secrets" }, { kind: "ConfigMap", name: "ca-bundle", namespace: "shared" }],
    requests: { cpu: 250, mem: 256 * MI },
    limits: { cpu: 1000, mem: 1 * GI },
    ageDays: 12,
  });
  b.deployment("payments", "worker", {
    replicas: S(2),
    containers: [{ name: "worker", image: img("payments-worker", "v2.14.1") }],
    volumes: [{ kind: "ConfigMap", name: "worker-config" }, { kind: "Secret", name: "api-secrets" }],
    failAt: t ? { 1: "crash" } : undefined,
    ageDays: 12,
  });
  b.deployment("payments", "cron", { replicas: 0, containers: [{ name: "cron", image: img("payments-cron", "v1.3.0") }], ageDays: 0.125 });
  b.statefulset("payments", "ledger", {
    replicas: 3,
    containers: [{ name: "postgres", image: "postgres:16.4" }],
    initContainers: [{ name: "init-schema", image: img("ledger-migrations", "v41") }],
    storage: "20Gi",
    requests: { cpu: 500, mem: 1 * GI },
    limits: { cpu: 2000, mem: 4 * GI },
    ageDays: 64,
  });
  b.cronjob("payments", "reconcile", "*/30 * * * *", { replicas: 1, containers: [{ name: "reconcile", image: img("payments-reconcile", "v0.9.2") }], history: ["complete", "complete", t ? "fail" : "complete", "complete"] });
  b.service("payments", "api", { app: "api" }, ["80/TCP->8080", "9901/TCP"]);
  b.service("payments", "worker-metrics", { app: "worker" }, ["9090/TCP"]);
  b.service("payments", "ledger", { app: "ledger" }, ["5432/TCP"]);
  b.certificate("payments", "api-tls", "api-tls", "letsencrypt-prod", true, ["api.payments.acme.io"]);
  b.ingress("payments", "api", ["api.payments.acme.io"], "api");

  // --- checkout ---
  b.configmap("checkout", "web-config", { API_URL: "http://api.payments", THEME: "spring" });
  b.secret("checkout", "web-session", { SESSION_KEY: "c2Vzc2lvbi1rZXk=" });
  b.deployment("checkout", "web", {
    replicas: S(4),
    containers: [{ name: "web", image: img("checkout-web", "v5.2.0") }],
    volumes: [{ kind: "ConfigMap", name: "web-config" }, { kind: "Secret", name: "web-session" }],
    rollout: t ? { pods: 1, image: img("checkout-web", "v5.3.0-rc1"), failure: "imagepull" } : undefined,
    ageDays: 30,
  });
  b.deployment("checkout", "cart", {
    replicas: S(2),
    containers: [{ name: "cart", image: img("cart", "v1.8.4") }],
    failAt: t ? { 1: "pending" } : undefined,
    requests: { cpu: 500, mem: 6 * GI },
    limits: { cpu: 1000, mem: 8 * GI },
    ageDays: 8,
  });
  b.statefulset("checkout", "redis", { replicas: 1, containers: [{ name: "redis", image: "redis:7.4-alpine" }], storage: "5Gi", ageDays: 70 });
  b.pvc("checkout", "exports", "50Gi", "Pending", 2);
  b.service("checkout", "web", { app: "web" }, ["443/TCP->8443"], "LoadBalancer");
  b.service("checkout", "cart", { app: "cart" }, ["80/TCP->8080"]);
  b.service("checkout", "redis", { app: "redis" }, ["6379/TCP"]);
  b.certificate("checkout", "web-tls", "web-tls", "letsencrypt-prod", !t, ["shop.acme.io", "www.shop.acme.io"]);
  b.ingress("checkout", "web", ["shop.acme.io", "www.shop.acme.io"], "web");

  // --- Gateway API: routes, and the policies that affect them ---
  const GW = "gateway.networking.k8s.io";
  const parentRefs = [{ name: "public", namespace: "payments", sectionName: "https" }];
  b.gateway("Gateway", "payments", "public", { gatewayClassName: "envoy", listeners: [{ name: "https", port: 443, protocol: "HTTPS" }] });
  b.gateway("HTTPRoute", "checkout", "shop", { parentRefs, hostnames: ["shop.acme.io"], rules: [{ backendRefs: [{ name: "web", port: 443 }, { name: "cart", port: 80 }] }] });
  b.gateway("HTTPRoute", "payments", "api", { parentRefs, hostnames: ["api.payments.acme.io"], rules: [{ backendRefs: [{ name: "api", port: 80 }] }] });
  b.gateway("GRPCRoute", "payments", "ledger", { parentRefs, rules: [{ backendRefs: [{ name: "ledger", port: 5432 }] }] });
  b.gateway("TLSRoute", "checkout", "redis", { parentRefs, hostnames: ["redis.shop.acme.io"], rules: [{ backendRefs: [{ name: "redis", port: 6379 }] }] });
  b.gateway("SecurityPolicy", "checkout", "shop-oidc", { targetRefs: [{ group: GW, kind: "HTTPRoute", name: "shop" }], oidc: { provider: { issuer: "https://login.acme.io" } } });
  b.gateway("BackendTrafficPolicy", "checkout", "shop-retries", { targetRefs: [{ group: GW, kind: "HTTPRoute", name: "shop" }], retry: { numRetries: 3 } });
  b.gateway("BackendTrafficPolicy", "payments", "gateway-defaults", { targetRefs: [{ group: GW, kind: "Gateway", name: "public" }], timeout: { http: { requestTimeout: "30s" } } }, "Overridden");
  b.gateway("ClientTrafficPolicy", "payments", "tls-1-3", { targetRefs: [{ group: GW, kind: "Gateway", name: "public", sectionName: "https" }], tls: { minVersion: "1.3" } });
  b.gateway("BackendTLSPolicy", "checkout", "web-tls", { targetRefs: [{ group: "", kind: "Service", name: "web" }], validation: { hostname: "web.checkout.svc", wellKnownCACertificates: "System" } });

  // --- HPAs, one per state ---
  b.hpa("payments", "api", [2, 10], [S(3), S(3)], 45);
  b.hpa("payments", "worker", [1, S(2)], [S(2), S(2)], 160, { limited: true });
  b.hpa("checkout", "web", [2, 12], [S(4), S(4) + 2], 93);
  b.hpa("checkout", "cart", [2, 5], [S(2), 0], undefined, { failure: "FailedGetResourceMetric" });

  // --- monitoring ---
  b.configmap("monitoring", "prometheus-config", { "prometheus.yml": "global:\n  scrape_interval: 30s\nscrape_configs:\n  - job_name: kubernetes-pods\n" }, 50);
  b.statefulset("monitoring", "prometheus", {
    replicas: 1,
    containers: [{ name: "prometheus", image: "prom/prometheus:v2.54.1" }],
    volumes: [{ kind: "ConfigMap", name: "prometheus-config" }],
    storage: "100Gi",
    failure: t ? "oom" : undefined,
    requests: { cpu: 500, mem: 2 * GI },
    limits: { cpu: 2000, mem: 2 * GI },
    ageDays: 50,
  });
  b.deployment("monitoring", "grafana", { replicas: 1, containers: [{ name: "grafana", image: "grafana/grafana:11.3.0" }], ageDays: 50 });
  b.daemonset("monitoring", "node-exporter", { replicas: 0, containers: [{ name: "node-exporter", image: "prom/node-exporter:v1.8.2" }], requests: { cpu: 50, mem: 32 * MI }, limits: { cpu: 200, mem: 64 * MI } });
  b.service("monitoring", "prometheus", { app: "prometheus" }, ["9090/TCP"]);
  b.service("monitoring", "grafana", { app: "grafana" }, ["3000/TCP"]);

  // --- kube-system ---
  b.configmap("kube-system", "coredns", { Corefile: ".:53 {\n    errors\n    health\n    kubernetes cluster.local in-addr.arpa ip6.arpa\n    forward . /etc/resolv.conf\n    cache 30\n}\n" }, 200);
  b.deployment("kube-system", "coredns", { replicas: 2, containers: [{ name: "coredns", image: "registry.k8s.io/coredns/coredns:v1.11.3" }], volumes: [{ kind: "ConfigMap", name: "coredns" }], ageDays: 200 });
  b.deployment("kube-system", "metrics-server", { replicas: 1, containers: [{ name: "metrics-server", image: "registry.k8s.io/metrics-server/metrics-server:v0.7.2" }], ageDays: 200 });
  b.daemonset("kube-system", "kube-proxy", { replicas: 0, containers: [{ name: "kube-proxy", image: "registry.k8s.io/kube-proxy:v1.31.4" }], ageDays: 200 });
  b.service("kube-system", "kube-dns", { "k8s-app": "kube-dns" }, ["53/UDP", "53/TCP", "9153/TCP"], "ClusterIP", 200);

  // --- cert-manager ---
  b.deployment("cert-manager", "cert-manager", { replicas: 1, containers: [{ name: "cert-manager-controller", image: "quay.io/jetstack/cert-manager-controller:v1.16.1" }], ageDays: 100 });

  // --- default ---
  b.service("default", "kubernetes", {}, ["443/TCP->6443"], "ClusterIP", 200);
  b.deployment("default", "hello", { replicas: 1, containers: [{ name: "hello", image: "nginxdemos/hello:0.4" }], ageDays: 3 });

  if (p.scaleTest) {
    for (let i = 0; i < 5; i++) {
      b.deployment("scale-test", `load-${"abcde"[i]}`, {
        replicas: 2000,
        containers: [{ name: "pause", image: "registry.k8s.io/pause:3.10" }],
        requests: { cpu: 5, mem: 8 * MI },
        limits: { cpu: 10, mem: 16 * MI },
        failAt: { 17: "crash", 403: "pending", 1290: "imagepull" },
        ageDays: 1,
        quiet: true,
      });
    }
  }
}

function buildSmall(w: World): void {
  const b = new Builder(w);
  ["default", "kube-system", "demo"].forEach((n, i) => b.namespace(n, 20 - i));
  b.node("kind-control-plane", { roles: ["control-plane"], cpu: 8, memGi: 16, ageDays: 20, ip: "172.18.0.2" });
  b.deployment("kube-system", "coredns", { replicas: 1, containers: [{ name: "coredns", image: "registry.k8s.io/coredns/coredns:v1.11.3" }], ageDays: 20 });
  b.daemonset("kube-system", "kube-proxy", { replicas: 0, containers: [{ name: "kube-proxy", image: "registry.k8s.io/kube-proxy:v1.31.4" }], ageDays: 20 });
  b.service("default", "kubernetes", {}, ["443/TCP->6443"], "ClusterIP", 20);
  b.configmap("demo", "echo-config", { GREETING: "hello from kind" }, 2);
  b.deployment("demo", "echo", { replicas: 2, containers: [{ name: "echo", image: "ealen/echo-server:0.9.2" }], volumes: [{ kind: "ConfigMap", name: "echo-config" }], failAt: { 1: "crash" }, ageDays: 2 });
  b.service("demo", "echo", { app: "echo" }, ["80/TCP->80"]);
}

const PROFILES: Record<string, Profile> = {
  staging: {
    seed: 11,
    scale: 1,
    troubled: true,
    scaleTest: true,
    extraNamespaces: ["scale-test"],
    nodes: [
      { name: "staging-pool-a-7x2k", roles: ["worker"], cpu: 8, memGi: 32 },
      { name: "staging-pool-a-9fqp", roles: ["worker"], cpu: 8, memGi: 32, pressure: "MemoryPressure" },
      { name: "staging-pool-b-m3dn", roles: ["worker"], cpu: 16, memGi: 64 },
      { name: "staging-cp-0", roles: ["control-plane"], cpu: 4, memGi: 16 },
    ],
  },
  "prod-eu": {
    seed: 23,
    scale: 2,
    troubled: true,
    extraNamespaces: ["search"],
    nodes: [
      ...Array.from({ length: 6 }, (_, i) => ({ name: `ip-10-0-${12 + i}-${40 + i * 7}.eu-west-1.compute.internal`, roles: ["worker"], cpu: 16, memGi: 64, ready: i !== 4 })),
      { name: "ip-10-0-1-10.eu-west-1.compute.internal", roles: ["control-plane"], cpu: 8, memGi: 32 },
    ],
  },
  "prod-us": {
    seed: 37,
    scale: 1.5,
    troubled: false,
    nodes: Array.from({ length: 4 }, (_, i) => ({ name: `gke-prod-us-default-pool-${["1a2b", "3c4d", "5e6f", "7g8h"][i]}`, roles: ["worker"], cpu: 16, memGi: 64 })),
  },
};

export function buildWorld(context: string): World {
  const p = PROFILES[context];
  const w = new World(context, p?.seed ?? hashString(context));
  if (p) {
    buildStandard(w, p);
    if (context === "prod-eu") {
      const b = new Builder(w);
      b.deployment("search", "indexer", {
        replicas: 3,
        containers: [{ name: "indexer", image: img("search-indexer", "v3.0.2") }],
        failAt: { 2: "oom" },
        requests: { cpu: 1000, mem: 4 * GI },
        limits: { cpu: 2000, mem: 4 * GI },
        ageDays: 5,
      });
      b.service("search", "indexer", { app: "indexer" }, ["9200/TCP"]);
    }
  } else {
    buildSmall(w);
  }
  // Prime owner status signatures.
  for (const o of w.objs.values()) if (o.wl) o.statusSig = JSON.stringify(w.workloadStatus(o));
  return w;
}

/** The tag before an image's (`api:1.4.2` → `api:1.4.1`), for a Deployment's older revision. */
function previousTag(image: string): string {
  const m = /^(.*):(v?)(\d+)\.(\d+)\.(\d+)$/.exec(image);
  if (!m) return `${image.replace(/:[^:/]*$/, "")}:previous`;
  const [, repo, v, maj, min, patch] = m;
  return Number(patch) > 0 ? `${repo}:${v}${maj}.${min}.${Number(patch) - 1}` : `${repo}:${v}${maj}.${Math.max(0, Number(min) - 1)}.9`;
}
