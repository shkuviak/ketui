// Manifests (GetObject), describe text, JSON schemas, and Apply for the mock world.
import { stringify, parse } from "yaml";
import { apiVersion } from "./kinds";
import { podStatus } from "./summary";
import { related } from "./relations";
import type { Obj, Template, World } from "./world";

const ts = (d: Date) => d.toISOString().replace(/\.\d+Z$/, "Z");
const cpu = (m: number) => (m % 1000 === 0 ? String(m / 1000) : `${m}m`);
const mem = (b: number) => (b % (1024 ** 3) === 0 ? `${b / 1024 ** 3}Gi` : `${Math.round(b / 1024 ** 2)}Mi`);

function b64(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function podSpec(tpl: Pick<Template, "containers" | "initContainers" | "volumes" | "requests" | "limits">, nodeName?: string) {
  const volumes = tpl.volumes.map((v) => ({
    name: v.name,
    ...(v.kind === "ConfigMap" ? { configMap: { name: v.name } } : v.kind === "Secret" ? { secret: { secretName: v.name } } : { persistentVolumeClaim: { claimName: v.name } }),
  }));
  const container = (c: { name: string; image: string }, main: boolean) => ({
    name: c.name,
    image: c.image,
    imagePullPolicy: "IfNotPresent",
    ...(main
      ? {
          ports: [{ containerPort: 8080, name: "http", protocol: "TCP" }],
          resources: { requests: { cpu: cpu(tpl.requests.cpu), memory: mem(tpl.requests.mem) }, limits: { cpu: cpu(tpl.limits.cpu), memory: mem(tpl.limits.mem) } },
          volumeMounts: tpl.volumes.map((v) => ({ name: v.name, mountPath: v.kind === "PersistentVolumeClaim" ? "/data" : `/etc/${v.name}`, readOnly: v.kind !== "PersistentVolumeClaim" })),
        }
      : {}),
  });
  return {
    ...(nodeName ? { nodeName } : {}),
    ...(tpl.initContainers?.length ? { initContainers: tpl.initContainers.map((c) => container(c, false)) } : {}),
    containers: tpl.containers.map((c, i) => container(c, i === 0)),
    restartPolicy: "Always",
    serviceAccountName: "default",
    terminationGracePeriodSeconds: 30,
    ...(volumes.length ? { volumes } : {}),
  };
}

export function manifest(w: World, o: Obj): Record<string, unknown> {
  const metadata: Record<string, unknown> = {
    name: o.name,
    ...(o.ns ? { namespace: o.ns } : {}),
    uid: o.uid,
    resourceVersion: o.rv,
    creationTimestamp: ts(o.created),
    ...(o.deleting ? { deletionTimestamp: ts(new Date()) } : {}),
    ...(Object.keys(o.labels).length ? { labels: { ...o.labels } } : {}),
    ...(Object.keys(o.annotations).length ? { annotations: { ...o.annotations } } : {}),
    ...(o.owners.length
      ? { ownerReferences: o.owners.map((ow) => ({ apiVersion: apiVersion(ow.kind), kind: ow.kind, name: ow.name, uid: ow.uid, controller: ow.controller, blockOwnerDeletion: true })) }
      : {}),
  };
  const m: Record<string, unknown> = { apiVersion: apiVersion(o.kind), kind: o.kind, metadata };
  switch (o.kind) {
    case "Pod": {
      const p = o.pod!;
      const main = p.containers.filter((c) => !c.init);
      m.spec = podSpec({ containers: main, initContainers: p.containers.filter((c) => c.init), volumes: p.volumes, requests: p.requests, limits: p.limits }, p.node || undefined);
      m.status = {
        phase: p.phase,
        ...(p.ip ? { podIP: p.ip, hostIP: "10.0.1.10" } : {}),
        ...(p.started ? { startTime: ts(p.started) } : {}),
        conditions: [
          { type: "PodScheduled", status: p.node ? "True" : "False", ...(p.node ? {} : { reason: "Unschedulable" }) },
          { type: "Ready", status: main.every((c) => c.ready) ? "True" : "False" },
        ],
        containerStatuses: main.map((c) => {
          const [kind, reason] = c.state.split(":");
          return {
            name: c.name,
            image: c.image,
            ready: c.ready,
            restartCount: c.restarts,
            started: kind === "running",
            state: kind === "running" ? { running: { startedAt: ts(p.started ?? o.created) } } : kind === "waiting" ? { waiting: { reason } } : { terminated: { reason, exitCode: reason === "Completed" ? 0 : 137 } },
            ...(c.restarts ? { lastState: { terminated: { reason: reason === "OOMKilled" ? "OOMKilled" : "Error", exitCode: reason === "OOMKilled" ? 137 : 2 } } } : {}),
          };
        }),
      };
      break;
    }
    case "Deployment":
    case "ReplicaSet":
    case "StatefulSet":
    case "DaemonSet": {
      const wl = o.wl!;
      const st = w.workloadStatus(o);
      m.spec = {
        ...(o.kind !== "DaemonSet" ? { replicas: wl.replicas } : {}),
        selector: { matchLabels: { ...wl.selector } },
        ...(o.kind === "Deployment" ? { strategy: { type: "RollingUpdate", rollingUpdate: { maxSurge: "25%", maxUnavailable: "25%" } }, revisionHistoryLimit: 10 } : {}),
        ...(o.kind === "StatefulSet" ? { serviceName: o.name, podManagementPolicy: "OrderedReady" } : {}),
        template: { metadata: { labels: { ...wl.template.labels } }, spec: podSpec(wl.template) },
      };
      m.status = {
        observedGeneration: wl.revision,
        replicas: st.current,
        readyReplicas: st.ready,
        ...(o.kind === "Deployment" ? { updatedReplicas: st.updated, availableReplicas: st.available } : {}),
        ...(o.kind === "Deployment"
          ? {
              conditions: [
                { type: "Available", status: st.ready > 0 || st.desired === 0 ? "True" : "False", reason: st.ready > 0 ? "MinimumReplicasAvailable" : "MinimumReplicasUnavailable" },
                { type: "Progressing", status: "True", reason: st.rolling ? "ReplicaSetUpdated" : "NewReplicaSetAvailable" },
              ],
            }
          : {}),
      };
      break;
    }
    case "Job":
      m.spec = { completions: o.job!.completions, backoffLimit: 6, template: { spec: podSpec(o.wl!.template) } };
      m.status = { startTime: ts(o.job!.start), ...(o.job!.end ? { completionTime: ts(o.job!.end), succeeded: 1 } : {}) };
      break;
    case "CronJob":
      m.spec = { schedule: o.job!.schedule, suspend: !!o.job!.suspend, concurrencyPolicy: "Forbid", jobTemplate: { spec: { template: { spec: podSpec(o.wl!.template) } } } };
      m.status = o.job!.lastSchedule ? { lastScheduleTime: ts(o.job!.lastSchedule) } : {};
      break;
    case "Service": {
      const s = o.svc!;
      m.spec = {
        type: s.type,
        clusterIP: s.clusterIp,
        ...(Object.keys(s.selector).length ? { selector: { ...s.selector } } : {}),
        ports: s.ports.map((p) => {
          const [port, target] = p.split("->");
          const [num, proto] = port.split("/");
          return { port: Number(num), protocol: proto, ...(target ? { targetPort: Number(target) } : {}) };
        }),
      };
      m.status = s.externalIp ? { loadBalancer: { ingress: [{ ip: s.externalIp }] } } : { loadBalancer: {} };
      break;
    }
    case "Node": {
      const n = o.node!;
      m.spec = { podCIDR: "10.42.0.0/24", ...(n.unschedulable ? { unschedulable: true } : {}) };
      m.status = {
        allocatable: { cpu: cpu(n.alloc.cpu), memory: mem(n.alloc.mem), pods: "110" },
        conditions: [
          { type: "MemoryPressure", status: n.pressure === "MemoryPressure" ? "True" : "False" },
          { type: "DiskPressure", status: n.pressure === "DiskPressure" ? "True" : "False" },
          { type: "Ready", status: n.ready ? "True" : "Unknown", reason: n.ready ? "KubeletReady" : "NodeStatusUnknown" },
        ],
        addresses: [{ type: "InternalIP", address: n.ip }, { type: "Hostname", address: o.name }],
        nodeInfo: { kubeletVersion: n.kubelet, containerRuntimeVersion: "containerd://1.7.22", osImage: "Ubuntu 22.04.5 LTS", architecture: "amd64" },
      };
      break;
    }
    case "Namespace":
      m.spec = { finalizers: ["kubernetes"] };
      m.status = { phase: o.nsPhase ?? "Active" };
      break;
    case "ConfigMap":
      m.data = { ...o.data };
      break;
    case "Secret":
      m.type = o.secretType;
      m.data = Object.fromEntries(Object.entries(o.data ?? {}).map(([k, v]) => [k, b64(v)]));
      break;
    case "PersistentVolumeClaim":
      m.spec = { accessModes: ["ReadWriteOnce"], storageClassName: o.pvc!.storageClass, resources: { requests: { storage: o.pvc!.capacity } }, ...(o.pvc!.volume ? { volumeName: o.pvc!.volume } : {}) };
      m.status = { phase: o.pvc!.phase, ...(o.pvc!.phase === "Bound" ? { capacity: { storage: o.pvc!.capacity } } : {}) };
      break;
    case "PersistentVolume":
      m.spec = { capacity: { storage: o.pv!.capacity }, accessModes: ["ReadWriteOnce"], persistentVolumeReclaimPolicy: o.pv!.reclaim, storageClassName: o.pv!.storageClass, claimRef: { namespace: o.pv!.claimNs, name: o.pv!.claimName } };
      m.status = { phase: o.pv!.phase };
      break;
    case "Event": {
      const e = o.ev!;
      Object.assign(m, {
        type: e.type,
        reason: e.reason,
        message: e.message,
        count: e.count,
        firstTimestamp: ts(o.created),
        lastTimestamp: ts(e.lastSeen),
        involvedObject: { kind: e.involvedKind, name: e.involvedName, namespace: e.involvedNs || undefined, uid: e.involvedUid },
        source: { component: e.reason === "Scheduled" ? "default-scheduler" : "kubelet" },
      });
      break;
    }
    case "Ingress":
      m.spec = {
        ingressClassName: o.ing!.className,
        rules: o.ing!.hosts.map((host) => ({ host, http: { paths: [{ path: "/", pathType: "Prefix", backend: { service: { name: o.ing!.service, port: { number: 80 } } } }] } })),
        tls: [{ hosts: o.ing!.hosts, secretName: `${o.name}-tls` }],
      };
      m.status = { loadBalancer: { ingress: [{ ip: o.ing!.address }] } };
      break;
    case "HTTPRoute":
    case "GRPCRoute":
    case "TLSRoute":
    case "Gateway":
    case "BackendTLSPolicy":
    case "SecurityPolicy":
    case "BackendTrafficPolicy":
    case "ClientTrafficPolicy": {
      const { spec, conditions } = o.gw!;
      m.spec = spec;
      m.status = o.kind === "Gateway" ? { conditions } : spec.targetRefs ? { ancestors: [{ controllerName: "gateway.envoyproxy.io/gatewayclass-controller", conditions }] } : {};
      break;
    }
    case "Certificate": {
      const c = o.cert!;
      m.spec = { secretName: c.secret, dnsNames: c.dnsNames, issuerRef: { name: c.issuer, kind: "ClusterIssuer" } };
      m.status = { conditions: [{ type: "Ready", status: c.ready ? "True" : "False", reason: c.ready ? "Ready" : "Issuing", message: c.message, lastTransitionTime: ts(o.created) }], ...(c.ready ? { notAfter: ts(new Date(Date.now() + 60 * 86_400_000)) } : {}) };
      break;
    }
    case "Kustomization": {
      const f = o.flux!;
      m.spec = { interval: "10m", path: f.path, prune: true, sourceRef: { kind: "GitRepository", name: f.source }, ...(f.suspended ? { suspend: true } : {}) };
      m.status = {
        conditions: [{ type: "Ready", status: f.ready ? "True" : "False", reason: f.ready ? "ReconciliationSucceeded" : "BuildFailed", message: f.message, lastTransitionTime: ts(f.lastReconcile) }],
        lastAppliedRevision: f.revision,
        lastAttemptedRevision: f.revision,
      };
      break;
    }
    case "CertificateRequest": {
      const c = o.cert!;
      m.spec = { issuerRef: { name: c.issuer, kind: "ClusterIssuer", group: "cert-manager.io" }, request: "LS0tLS1CRUdJTiBDRVJUSUZJQ0FURSBSRVFVRVNULS0tLS0K", usages: ["digital signature", "key encipherment"] };
      m.status = {
        conditions: [
          { type: "Approved", status: "True", reason: "cert-manager.io", message: "Certificate request has been approved by cert-manager.io", lastTransitionTime: ts(o.created) },
          { type: "Ready", status: c.ready ? "True" : "False", reason: c.ready ? "Issued" : "Failed", message: c.ready ? "Certificate fetched from issuer successfully" : c.message, lastTransitionTime: ts(o.created) },
        ],
      };
      break;
    }
  }
  return m;
}

export function toYaml(w: World, o: Obj): string {
  return stringify(manifest(w, o), { lineWidth: 0 });
}

// ---------- JSON schemas ----------
// Shaped like the Backend's conversion of the cluster's OpenAPI v3 schema, with (shortened) upstream
// descriptions, so validation and field docs (US-7.12) have something real to show.

const d = <T extends object>(description: string, schema: T) => ({ ...schema, description });
const MORE = (path: string) => ` More info: https://kubernetes.io/docs/${path}`;

const metadataSchema = d("Standard object's metadata." + MORE("reference/using-api/api-concepts/"), {
  type: "object",
  required: ["name"],
  properties: {
    name: d("Name must be unique within a namespace. It is required when creating resources, and cannot be updated." + MORE("concepts/overview/working-with-objects/names#names"), { type: "string", pattern: "^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$", maxLength: 253 }),
    namespace: d("Namespace defines the space within which each name must be unique. An empty namespace is equivalent to the \"default\" namespace.", { type: "string" }),
    labels: d("Map of string keys and values that can be used to organize and categorize (scope and select) objects. May match selectors of replication controllers and services." + MORE("concepts/overview/working-with-objects/labels"), { type: "object", additionalProperties: { type: "string" } }),
    annotations: d("Annotations is an unstructured key value map stored with a resource that may be set by external tools to store and retrieve arbitrary metadata. They are not queryable." + MORE("concepts/overview/working-with-objects/annotations"), { type: "object", additionalProperties: { type: "string" } }),
    uid: d("UID is the unique in time and space value for this object. It is typically generated by the server on successful creation of a resource and is not allowed to change on PUT operations.", { type: "string" }),
    resourceVersion: d("An opaque value that represents the internal version of this object that can be used by clients to determine when objects have changed. Read-only.", { type: "string" }),
    creationTimestamp: d("A timestamp representing the server time when this object was created. Read-only.", { type: "string", format: "date-time" }),
    ownerReferences: d("List of objects depended by this object. If ALL objects in the list have been deleted, this object will be garbage collected.", { type: "array", items: { type: "object" } }),
  },
});
const containerSchema = d("A single application container that you want to run within a pod.", {
  type: "object",
  required: ["name", "image"],
  properties: {
    name: d("Name of the container specified as a DNS_LABEL. Each container in a pod must have a unique name. Cannot be updated.", { type: "string" }),
    image: d("Container image name. This field is optional to allow higher level config management to default or override container images in workload controllers like Deployments and StatefulSets." + MORE("concepts/containers/images"), { type: "string", minLength: 1 }),
    imagePullPolicy: d("Image pull policy. One of Always, Never, IfNotPresent. Defaults to Always if :latest tag is specified, or IfNotPresent otherwise. Cannot be updated." + MORE("concepts/containers/images#updating-images"), { type: "string", enum: ["Always", "IfNotPresent", "Never"] }),
    args: d("Arguments to the entrypoint. The container image's CMD is used if this is not provided.", { type: "array", items: { type: "string" } }),
    command: d("Entrypoint array. Not executed within a shell. The container image's ENTRYPOINT is used if this is not provided.", { type: "array", items: { type: "string" } }),
    env: d("List of environment variables to set in the container. Cannot be updated.", { type: "array", items: { type: "object", required: ["name"], properties: { name: d("Name of the environment variable. Must be a C_IDENTIFIER.", { type: "string" }), value: d("Variable references $(VAR_NAME) are expanded using the previously defined environment variables in the container and any service environment variables.", { type: "string" }) } } }),
    ports: d("List of ports to expose from the container. Not specifying a port here DOES NOT prevent that port from being exposed.", { type: "array", items: { type: "object", required: ["containerPort"], properties: { containerPort: d("Number of port to expose on the pod's IP address. This must be a valid port number, 0 < x < 65536.", { type: "integer", format: "int32", minimum: 1, maximum: 65535 }), name: d("If specified, this must be an IANA_SVC_NAME and unique within the pod. Each named port in a pod must have a unique name.", { type: "string" }), protocol: d("Protocol for port. Must be UDP, TCP, or SCTP. Defaults to \"TCP\".", { type: "string", enum: ["TCP", "UDP", "SCTP"], default: "TCP" }) } } }),
    resources: d("Compute Resources required by this container. Cannot be updated." + MORE("concepts/configuration/manage-resources-containers/"), { type: "object", properties: { requests: d("Requests describes the minimum amount of compute resources required.", { type: "object", additionalProperties: { "x-kubernetes-int-or-string": true } }), limits: d("Limits describes the maximum amount of compute resources allowed.", { type: "object", additionalProperties: { "x-kubernetes-int-or-string": true } }) } }),
  },
});
const podSpecSchema = d("PodSpec is a description of a pod.", {
  type: "object",
  required: ["containers"],
  properties: {
    containers: d("List of containers belonging to the pod. Containers cannot currently be added or removed. There must be at least one container in a Pod. Cannot be updated.", { type: "array", minItems: 1, items: containerSchema }),
    initContainers: d("List of initialization containers belonging to the pod. Init containers are executed in order prior to containers being started." + MORE("concepts/workloads/pods/init-containers/"), { type: "array", items: containerSchema }),
    restartPolicy: d("Restart policy for all containers within the pod. One of Always, OnFailure, Never. Default to Always.", { type: "string", enum: ["Always", "OnFailure", "Never"], default: "Always" }),
    nodeName: d("NodeName indicates in which node this pod is scheduled. If empty, this pod is a candidate for scheduling by the scheduler defined in schedulerName.", { type: "string" }),
    serviceAccountName: d("ServiceAccountName is the name of the ServiceAccount to use to run this pod." + MORE("tasks/configure-pod-container/configure-service-account/"), { type: "string" }),
    terminationGracePeriodSeconds: d("Optional duration in seconds the pod needs to terminate gracefully. Defaults to 30 seconds.", { type: "integer", format: "int64", minimum: 0 }),
    volumes: d("List of volumes that can be mounted by containers belonging to the pod." + MORE("concepts/storage/volumes"), { type: "array", items: { type: "object" } }),
  },
});

export function jsonSchema(kind: string): string {
  const base = (description: string, spec: object | undefined, extra: object = {}) => ({
    $schema: "http://json-schema.org/draft-07/schema#",
    description,
    type: "object",
    required: ["apiVersion", "kind", "metadata"],
    properties: {
      apiVersion: d("APIVersion defines the versioned schema of this representation of an object. Servers should convert recognized schemas to the latest internal value." + MORE("reference/using-api/api-concepts/"), { type: "string" }),
      kind: d("Kind is a string value representing the REST resource this object represents. In CamelCase. Cannot be updated.", { type: "string", const: kind }),
      metadata: metadataSchema,
      ...(spec ? { spec } : {}),
      status: d("Most recently observed status. Populated by the system. Read-only.", { type: "object" }),
      ...extra,
    },
  });
  switch (kind) {
    case "Deployment":
      return JSON.stringify(
        base(
          "Deployment enables declarative updates for Pods and ReplicaSets.",
          d("Specification of the desired behavior of the Deployment.", {
            type: "object",
            required: ["selector", "template"],
            properties: {
              replicas: d("Number of desired pods. This is a pointer to distinguish between explicit zero and not specified. Defaults to 1.", { type: "integer", format: "int32", minimum: 0 }),
              revisionHistoryLimit: d("The number of old ReplicaSets to retain to allow rollback. Defaults to 10.", { type: "integer", format: "int32", minimum: 0 }),
              selector: d("Label selector for pods. Existing ReplicaSets whose pods are selected by this will be the ones affected by this deployment. It must match the pod template's labels.", { type: "object", properties: { matchLabels: d("matchLabels is a map of {key,value} pairs.", { type: "object", additionalProperties: { type: "string" } }) } }),
              strategy: d("The deployment strategy to use to replace existing pods with new ones.", { type: "object", properties: { type: d("Type of deployment. Can be \"Recreate\" or \"RollingUpdate\". Default is RollingUpdate.", { type: "string", enum: ["RollingUpdate", "Recreate"] }), rollingUpdate: d("Rolling update config params. Present only if DeploymentStrategyType = RollingUpdate.", { type: "object", properties: { maxSurge: d("The maximum number of pods that can be scheduled above the desired number of pods. Value can be an absolute number (ex: 5) or a percentage of desired pods (ex: 10%). Defaults to 25%.", { "x-kubernetes-int-or-string": true }), maxUnavailable: d("The maximum number of pods that can be unavailable during the update. Value can be an absolute number (ex: 5) or a percentage of desired pods (ex: 10%). Defaults to 25%.", { "x-kubernetes-int-or-string": true }) } }) } }),
              template: d("Template describes the pods that will be created. The only allowed template.spec.restartPolicy value is \"Always\".", { type: "object", properties: { metadata: d("Standard object's metadata of the pods.", { type: "object", properties: metadataSchema.properties }), spec: podSpecSchema } }),
            },
          }),
        ),
      );
    case "Pod":
      return JSON.stringify(base("Pod is a collection of containers that can run on a host. This resource is created by clients and scheduled onto hosts.", podSpecSchema));
    case "ConfigMap":
      return JSON.stringify(
        base("ConfigMap holds configuration data for pods to consume.", undefined, {
          data: d("Data contains the configuration data. Each key must consist of alphanumeric characters, '-', '_' or '.'. Values with non-UTF-8 byte sequences must use the BinaryData field.", { type: "object", additionalProperties: { type: "string" } }),
          binaryData: d("BinaryData contains the binary data. Each key must consist of alphanumeric characters, '-', '_' or '.'.", { type: "object", additionalProperties: { type: "string", format: "byte" } }),
        }),
      );
  }
  return "";
}

// ---------- describe ----------

function age(d: Date): string {
  const s = Math.max(0, Math.round((Date.now() - d.getTime()) / 1000));
  if (s < 120) return `${s}s`;
  if (s < 7200) return `${Math.floor(s / 60)}m`;
  if (s < 172800) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

function kv(rec: Record<string, string>, indent: string): string {
  const e = Object.entries(rec);
  if (!e.length) return "<none>";
  return e.map(([k, v], i) => `${i ? indent : ""}${k}=${v}`).join("\n");
}

export function describe(w: World, o: Obj): string {
  const L: string[] = [];
  const row = (k: string, v: string | number) => L.push(`${(k + ":").padEnd(20)}${v}`);
  row("Name", o.name);
  if (o.ns) row("Namespace", o.ns);
  row("Labels", kv(o.labels, " ".repeat(20)));
  row("Annotations", kv(o.annotations, " ".repeat(20)));
  row("CreationTimestamp", o.created.toUTCString());
  if (o.owners.length) row("Controlled By", `${o.owners[0].kind}/${o.owners[0].name}`);
  switch (o.kind) {
    case "Pod": {
      const p = o.pod!;
      row("Node", p.node ? `${p.node}/10.0.1.10` : "<none>");
      row("Status", podStatus(o));
      row("IP", p.ip || "<none>");
      L.push("Containers:");
      for (const c of p.containers) {
        L.push(`  ${c.name}:`);
        L.push(`    Image:          ${c.image}`);
        const [st, reason] = c.state.split(":");
        L.push(`    State:          ${st[0].toUpperCase()}${st.slice(1)}${reason ? `\n      Reason:       ${reason}` : ""}`);
        if (c.restarts) L.push(`    Last State:     Terminated\n      Reason:       ${p.failure === "oom" ? "OOMKilled" : "Error"}\n      Exit Code:    ${p.failure === "oom" ? 137 : 2}`);
        L.push(`    Ready:          ${c.ready ? "True" : "False"}`);
        L.push(`    Restart Count:  ${c.restarts}`);
        if (!c.init) {
          L.push(`    Requests:\n      cpu:     ${cpu(p.requests.cpu)}\n      memory:  ${mem(p.requests.mem)}`);
          L.push(`    Limits:\n      cpu:     ${cpu(p.limits.cpu)}\n      memory:  ${mem(p.limits.mem)}`);
        }
      }
      L.push("Conditions:", "  Type              Status", `  PodScheduled      ${p.node ? "True" : "False"}`, `  Ready             ${p.containers.every((c) => c.ready) ? "True" : "False"}`);
      L.push("Volumes:");
      for (const v of p.volumes) L.push(`  ${v.name}:\n    Type:  ${v.kind}\n    Name:  ${v.name}${v.namespace ? ` (namespace ${v.namespace})` : ""}`);
      if (!p.volumes.length) L.push("  <none>");
      L.push(`QoS Class:          ${p.requests.cpu === p.limits.cpu && p.requests.mem === p.limits.mem ? "Guaranteed" : "Burstable"}`);
      break;
    }
    case "Deployment":
    case "ReplicaSet":
    case "StatefulSet":
    case "DaemonSet": {
      const st = w.workloadStatus(o);
      row("Selector", kv(o.wl!.selector, ""));
      row("Replicas", `${st.desired} desired | ${st.updated} updated | ${st.current} total | ${st.available} available | ${st.current - st.available} unavailable`);
      if (o.kind === "Deployment") row("StrategyType", "RollingUpdate");
      L.push("Pod Template:", `  Labels:  ${kv(o.wl!.template.labels, "           ")}`, "  Containers:");
      for (const c of o.wl!.template.containers) L.push(`   ${c.name}:`, `    Image:  ${c.image}`);
      if (o.kind === "Deployment") {
        const rses = related(w, o, "owned");
        const newest = rses.reduce<Obj | undefined>((a, b) => (!a || (b.wl?.revision ?? 0) > (a.wl?.revision ?? 0) ? b : a), undefined);
        L.push(`OldReplicaSets:     ${rses.filter((r) => r !== newest && (r.wl?.replicas ?? 0) > 0).map((r) => r.name).join(", ") || "<none>"}`);
        L.push(`NewReplicaSet:      ${newest ? `${newest.name} (${w.workloadStatus(newest).current}/${newest.wl!.replicas} replicas created)` : "<none>"}`);
      }
      break;
    }
    case "Service": {
      const s = o.svc!;
      row("Selector", kv(s.selector, ""));
      row("Type", s.type);
      row("IP", s.clusterIp);
      for (const p of s.ports) row("Port", p);
      row("Endpoints", related(w, o, "pods").filter((p) => p.pod?.ip).map((p) => `${p.pod!.ip}:8080`).join(",") || "<none>");
      break;
    }
    case "Node": {
      const n = o.node!;
      row("Roles", n.roles.join(","));
      row("Unschedulable", String(n.unschedulable));
      L.push("Conditions:", `  Ready             ${n.ready ? "True" : "Unknown"}`, `  MemoryPressure    ${n.pressure === "MemoryPressure" ? "True" : "False"}`);
      L.push("Allocatable:", `  cpu:     ${cpu(n.alloc.cpu)}`, `  memory:  ${mem(n.alloc.mem)}`);
      const pods = related(w, o, "pods");
      L.push(`Non-terminated Pods: (${pods.length} in total)`);
      for (const p of pods.slice(0, 40)) L.push(`  ${p.ns.padEnd(16)}${p.name}`);
      break;
    }
    case "ConfigMap":
    case "Secret":
      L.push("", "Data", "====");
      for (const [k, v] of Object.entries(o.data ?? {})) L.push(`${k}:`, "----", o.kind === "Secret" ? `${v.length} bytes` : v, "");
      break;
    default: {
      const m = manifest(w, o);
      if (m.spec) L.push("Spec:", ...stringify(m.spec).trimEnd().split("\n").map((l) => `  ${l}`));
      if (m.status) L.push("Status:", ...stringify(m.status).trimEnd().split("\n").map((l) => `  ${l}`));
    }
  }
  const evs = w.eventsOf(o.uid).sort((a, b) => a.ev!.lastSeen.getTime() - b.ev!.lastSeen.getTime());
  L.push("Events:");
  if (!evs.length) L.push("  <none>");
  else {
    L.push("  Type     Reason             Age    From               Message", "  ----     ------             ----   ----               -------");
    for (const e of evs) {
      const a = e.ev!.count > 1 ? `${age(e.ev!.lastSeen)} (x${e.ev!.count} over ${age(e.created)})` : age(e.ev!.lastSeen);
      L.push(`  ${e.ev!.type.padEnd(9)}${e.ev!.reason.padEnd(19)}${a.padEnd(7)}${(e.ev!.reason === "Scheduled" ? "default-scheduler" : "kubelet").padEnd(19)}${e.ev!.message}`);
    }
  }
  return L.join("\n") + "\n";
}

// ---------- apply ----------

export class ApplyError extends Error {}

type Doc = { apiVersion?: unknown; kind?: unknown; metadata?: { name?: unknown; labels?: unknown; annotations?: unknown }; spec?: Record<string, unknown>; data?: unknown };

function strRecord(v: unknown): Record<string, string> | undefined {
  if (v == null) return {};
  if (typeof v !== "object" || Array.isArray(v)) return undefined;
  return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, String(x)]));
}

function images(spec: unknown): { name: string; image: string }[] | undefined {
  const cs = (spec as { containers?: unknown } | undefined)?.containers;
  if (!Array.isArray(cs)) return undefined;
  return cs.map((c: { name?: unknown; image?: unknown }) => ({ name: String(c?.name ?? ""), image: String(c?.image ?? "") }));
}

/** Validate & apply a YAML edit to the model. Returns true if spec.replicas changed (caller rescales). */
export function applyYaml(o: Obj, text: string): { replicas?: number; imagesChanged: boolean } {
  let doc: Doc;
  try {
    doc = parse(text) as Doc;
  } catch (e) {
    throw new ApplyError(`error parsing YAML: ${(e as Error).message}`);
  }
  if (!doc || typeof doc !== "object") throw new ApplyError("YAML document is empty");
  if (doc.kind !== o.kind) throw new ApplyError(`kind mismatch: document is ${String(doc.kind)}, expected ${o.kind}`);
  if (doc.metadata?.name !== o.name) throw new ApplyError(`name mismatch: document is ${String(doc.metadata?.name)}, expected ${o.name}`);
  const labels = strRecord(doc.metadata?.labels);
  const annotations = strRecord(doc.metadata?.annotations);
  if (!labels || !annotations) throw new ApplyError("metadata.labels and metadata.annotations must be maps of strings");
  o.labels = labels;
  o.annotations = annotations;
  const result: { replicas?: number; imagesChanged: boolean } = { imagesChanged: false };
  if (o.wl && doc.spec) {
    const r = doc.spec.replicas;
    if (r !== undefined && o.kind !== "DaemonSet") {
      if (typeof r !== "number" || !Number.isInteger(r) || r < 0) throw new ApplyError(`spec.replicas: Invalid value: ${JSON.stringify(r)}: must be a non-negative integer`);
      if (r !== o.wl.replicas) result.replicas = r;
    }
    const tplSpec = (doc.spec.template as { spec?: unknown } | undefined)?.spec ?? (doc.spec.jobTemplate as { spec?: { template?: { spec?: unknown } } } | undefined)?.spec?.template?.spec;
    const imgs = images(tplSpec);
    if (imgs) {
      if (imgs.some((c) => !c.image)) throw new ApplyError("spec.template.spec.containers[].image: Required value");
      const before = JSON.stringify(o.wl.template.containers);
      o.wl.template = { ...o.wl.template, containers: imgs };
      result.imagesChanged = before !== JSON.stringify(imgs);
    }
  }
  if (o.kind === "Pod" && doc.spec) {
    const imgs = images(doc.spec);
    if (imgs) {
      for (const c of o.pod!.containers) {
        const n = imgs.find((x) => x.name === c.name);
        if (n && n.image !== c.image) c.image = n.image;
      }
    }
  }
  if (o.kind === "ConfigMap") {
    const data = strRecord(doc.data);
    if (!data) throw new ApplyError("data must be a map of strings");
    o.data = data;
  }
  if (o.kind === "Secret") {
    const data = strRecord(doc.data);
    if (!data) throw new ApplyError("data must be a map of strings");
    try {
      o.data = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, new TextDecoder().decode(Uint8Array.from(atob(v), (ch) => ch.charCodeAt(0)))]));
    } catch {
      throw new ApplyError("data: illegal base64 data");
    }
  }
  return result;
}
