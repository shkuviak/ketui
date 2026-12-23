// Kind definitions (discovery) for the mock cluster.
import contractCapabilities from "../../../../testdata/contract/capabilities.json";
import contractColumns from "../../../../testdata/contract/columns.json";
import { create } from "@bufbuild/protobuf";
import {
  Capability,
  ColumnType,
  KindSchema,
  KindRefSchema,
  RelationInfoSchema,
  type Kind,
  type KindRef,
  type RelationInfo,
} from "../../gen/ketui/v1/types_pb";

type Col = [key: string, title: string, type: ColumnType, priority?: number];

interface KindDef {
  group: string;
  version: string;
  kind: string;
  resource: string;
  namespaced: boolean;
  shortNames: string[];
  core: boolean;
  columns: Col[];
}

const S = ColumnType.STRING;
const N = ColumnType.NUMBER;
const A = ColumnType.AGE;
const Q = ColumnType.QUANTITY;

const AGE: Col = ["age", "Age", A, 0];

const DEFS: KindDef[] = [
  {
    group: "", version: "v1", kind: "Pod", resource: "pods", namespaced: true, shortNames: ["po"], core: true,
    columns: [["ready", "Ready", S, 0], ["status", "Status", S, 0], ["restarts", "Restarts", N, 0], ["node", "Node", S, 2], ["ip", "IP", S, 3], AGE],
  },
  {
    group: "apps", version: "v1", kind: "Deployment", resource: "deployments", namespaced: true, shortNames: ["deploy"], core: true,
    columns: [["ready", "Ready", S, 0], ["updated", "Up-to-date", N, 1], ["available", "Available", N, 1], AGE],
  },
  {
    group: "apps", version: "v1", kind: "ReplicaSet", resource: "replicasets", namespaced: true, shortNames: ["rs"], core: true,
    columns: [["desired", "Desired", N, 0], ["current", "Current", N, 1], ["ready", "Ready", N, 0], AGE],
  },
  {
    group: "apps", version: "v1", kind: "StatefulSet", resource: "statefulsets", namespaced: true, shortNames: ["sts"], core: true,
    columns: [["ready", "Ready", S, 0], AGE],
  },
  {
    group: "apps", version: "v1", kind: "DaemonSet", resource: "daemonsets", namespaced: true, shortNames: ["ds"], core: true,
    columns: [["desired", "Desired", N, 0], ["current", "Current", N, 1], ["ready", "Ready", N, 0], ["updated", "Up-to-date", N, 2], ["available", "Available", N, 2], AGE],
  },
  {
    group: "batch", version: "v1", kind: "Job", resource: "jobs", namespaced: true, shortNames: [], core: true,
    columns: [["status", "Status", S, 0], ["completions", "Completions", S, 0], ["duration", "Duration", S, 1], AGE],
  },
  {
    group: "batch", version: "v1", kind: "CronJob", resource: "cronjobs", namespaced: true, shortNames: ["cj"], core: true,
    columns: [["schedule", "Schedule", S, 0], ["suspend", "Suspend", S, 1], ["active", "Active", N, 1], ["last_schedule", "Last schedule", A, 0], AGE],
  },
  {
    group: "", version: "v1", kind: "Service", resource: "services", namespaced: true, shortNames: ["svc"], core: true,
    columns: [["type", "Type", S, 0], ["cluster_ip", "Cluster IP", S, 1], ["external_ip", "External IP", S, 2], ["ports", "Ports", S, 0], AGE],
  },
  {
    group: "", version: "v1", kind: "Node", resource: "nodes", namespaced: false, shortNames: ["no"], core: true,
    columns: [["status", "Status", S, 0], ["roles", "Roles", S, 0], ["version", "Version", S, 1], ["internal_ip", "Internal IP", S, 2], AGE],
  },
  {
    group: "", version: "v1", kind: "Namespace", resource: "namespaces", namespaced: false, shortNames: ["ns"], core: true,
    columns: [["status", "Status", S, 0], AGE],
  },
  {
    group: "", version: "v1", kind: "ConfigMap", resource: "configmaps", namespaced: true, shortNames: ["cm"], core: true,
    columns: [AGE],
  },
  {
    group: "", version: "v1", kind: "Secret", resource: "secrets", namespaced: true, shortNames: [], core: true,
    columns: [AGE], // as the Backend: a metadata-only informer has no type or data
  },
  {
    group: "", version: "v1", kind: "PersistentVolumeClaim", resource: "persistentvolumeclaims", namespaced: true, shortNames: ["pvc"], core: true,
    columns: [["status", "Status", S, 0], ["volume", "Volume", S, 1], ["capacity", "Capacity", Q, 0], ["access_modes", "Access modes", S, 2], ["storage_class", "Storage class", S, 2], AGE],
  },
  {
    group: "", version: "v1", kind: "PersistentVolume", resource: "persistentvolumes", namespaced: false, shortNames: ["pv"], core: false,
    columns: [["capacity", "Capacity", Q, 0], ["access_modes", "Access modes", S, 2], ["reclaim_policy", "Reclaim policy", S, 2], ["status", "Status", S, 0], ["claim", "Claim", S, 0], ["storage_class", "Storage class", S, 1], AGE],
  },
  {
    group: "", version: "v1", kind: "Event", resource: "events", namespaced: true, shortNames: ["ev"], core: true,
    columns: [["last_seen", "Last seen", A, 0], ["type", "Type", S, 0], ["reason", "Reason", S, 0], ["object", "Object", S, 1], ["message", "Message", S, 0], ["count", "Count", N, 2]],
  },
  {
    group: "autoscaling", version: "v2", kind: "HorizontalPodAutoscaler", resource: "horizontalpodautoscalers", namespaced: true, shortNames: ["hpa"], core: false,
    columns: [["target", "Target", S, 1], ["metrics", "Metrics", S, 0], ["replicas", "Replicas", N, 0], ["min", "Min", N, 2], ["max", "Max", N, 2], ["status", "Status", S, 0], AGE],
  },
  {
    group: "networking.k8s.io", version: "v1", kind: "Ingress", resource: "ingresses", namespaced: true, shortNames: ["ing"], core: false,
    columns: [["class", "Class", S, 1], ["hosts", "Hosts", S, 0], ["address", "Address", S, 1], ["ports", "Ports", S, 2], AGE],
  },
  {
    group: "cert-manager.io", version: "v1", kind: "Certificate", resource: "certificates", namespaced: true, shortNames: ["cert", "certs"], core: false,
    columns: [["ready", "Ready", S, 0], ["secret", "Secret", S, 0], ["issuer", "Issuer", S, 1], AGE],
  },
  {
    group: "cert-manager.io", version: "v1", kind: "CertificateRequest", resource: "certificaterequests", namespaced: true, shortNames: ["cr", "crs"], core: false,
    columns: [["approved", "Approved", S, 0], ["ready", "Ready", S, 0], ["issuer", "Issuer", S, 1], AGE],
  },
  {
    group: "kustomize.toolkit.fluxcd.io", version: "v1", kind: "Kustomization", resource: "kustomizations", namespaced: true, shortNames: ["ks"], core: false,
    columns: [["ready", "Ready", S, 0], ["suspended", "Suspended", S, 0], ["status", "Status", S, 1], AGE],
  },
  // Gateway API and Envoy Gateway: no typed columns, as in the Backend.
  ...([
    ["HTTPRoute", "httproutes", []],
    ["GRPCRoute", "grpcroutes", []],
    ["TLSRoute", "tlsroutes", []],
    ["Gateway", "gateways", ["gtw"]],
    ["BackendTLSPolicy", "backendtlspolicies", ["btlspolicy"]],
  ] as const).map(([kind, resource, shortNames]): KindDef => ({
    group: "gateway.networking.k8s.io", version: "v1", kind, resource, namespaced: true, shortNames: [...shortNames], core: false, columns: [AGE],
  })),
  ...([
    ["SecurityPolicy", "securitypolicies", ["sp"]],
    ["BackendTrafficPolicy", "backendtrafficpolicies", ["btp"]],
    ["ClientTrafficPolicy", "clienttrafficpolicies", ["ctp"]],
  ] as const).map(([kind, resource, shortNames]): KindDef => ({
    group: "gateway.envoyproxy.io", version: "v1alpha1", kind, resource, namespaced: true, shortNames: [...shortNames], core: false, columns: [AGE],
  })),
];

const READ_VERBS = ["get", "list", "watch"];
const WRITE_VERBS = ["create", "update", "patch", "delete", "deletecollection"];

const BY_KIND = new Map(DEFS.map((d) => [d.kind, d]));

export function kindDef(kind: string): KindDef | undefined {
  return BY_KIND.get(kind);
}

export function isNamespaced(kind: string): boolean {
  return BY_KIND.get(kind)?.namespaced ?? true;
}

export function kindRef(kind: string): KindRef {
  const d = BY_KIND.get(kind);
  return create(KindRefSchema, { group: d?.group ?? "", version: d?.version ?? "v1", kind });
}

export function apiVersion(kind: string): string {
  const d = BY_KIND.get(kind);
  if (!d) return "v1";
  return d.group ? `${d.group}/${d.version}` : d.version;
}

export function columnKeys(kind: string): string[] {
  return BY_KIND.get(kind)?.columns.map((c) => c[0]) ?? ["age"];
}

/** Resolve a KindRef from a request: matches on kind (case-insensitive), resource or short name, and group when given. */
export function resolveKind(ref: KindRef | undefined): KindDef | undefined {
  if (!ref) return undefined;
  const k = ref.kind.toLowerCase();
  return DEFS.find(
    (d) =>
      (d.kind.toLowerCase() === k || d.resource === k || d.shortNames.includes(k)) &&
      (ref.group === "" || ref.group === d.group || d.group === ""),
  );
}

/**
 * What the Backend says each kind can do: the contract file the Backend's own test checks
 * (internal/kube/capabilities.go), so the two never drift. Kinds it doesn't list have none.
 */
const CAPABILITIES: Record<string, Capability[]> = Object.fromEntries(
  Object.entries(contractCapabilities as Record<string, string[]>).map(([kind, caps]) => [kind, caps.map((c) => Capability[c as keyof typeof Capability])]),
);

export function listKinds(): Kind[] {
  return DEFS.map((d) => {
    const verbs = [...READ_VERBS, ...(d.kind === "Event" ? [] : WRITE_VERBS)];
    return create(KindSchema, {
      group: d.group,
      version: d.version,
      kind: d.kind,
      resource: d.resource,
      namespaced: d.namespaced,
      shortNames: d.shortNames,
      verbs,
      capabilities: CAPABILITIES[`${d.group}/${d.kind}`] ?? [],
      core: d.core,
      columns: d.columns.map(([key, title, type, priority]) => ({ key, title, type, priority: priority ?? 0 })),
    });
  });
}

/** The kinds the Backend knows without discovery: those it has typed columns for. */
export function listBuiltinKinds(): Kind[] {
  return listKinds().filter((k) => `${k.group}/${k.kind}` in contractColumns);
}

const WORKLOADS = ["Deployment", "ReplicaSet", "StatefulSet", "DaemonSet", "Job", "CronJob"];

export function isWorkload(kind: string): boolean {
  return WORKLOADS.includes(kind);
}

const REL_TITLES: Record<string, [title: string, target: string]> = {
  owner: ["Owner", ""],
  owned: ["Owned", ""],
  events: ["Events", "Event"],
  pods: ["Pods", "Pod"],
  node: ["Node", "Node"],
  services: ["Services", "Service"],
  configmaps: ["ConfigMaps", "ConfigMap"],
  secrets: ["Secrets", "Secret"],
  pvcs: ["PVCs", "PersistentVolumeClaim"],
  pv: ["PersistentVolume", "PersistentVolume"],
  policies: ["Policies", ""],
  backends: ["Backends", ""],
  gateways: ["Gateways", ""],
  target: ["Target", ""],
};

/** What a Relation says about its members, besides their kind's columns. */
const REL_COLUMNS: Record<string, Col[]> = { policies: [["via", "Via", S, 0]] };

const ROUTES = ["HTTPRoute", "GRPCRoute", "TLSRoute"];

/** Every Relation name the engine knows (layout validation). */
export const RELATION_NAMES: ReadonlySet<string> = new Set(Object.keys(REL_TITLES));

export function relationsFor(kind: string): string[] {
  const rels = ["owner", "owned", "events"];
  if (isWorkload(kind)) rels.push("pods", "configmaps", "secrets", "pvcs");
  if (kind === "Pod") rels.push("node", "services", "configmaps", "secrets", "pvcs");
  if (["Service", "Node", "ConfigMap", "Secret", "PersistentVolumeClaim"].includes(kind)) rels.push("pods");
  if (kind === "PersistentVolumeClaim") rels.push("pv");
  if (kind === "HorizontalPodAutoscaler") rels.push("target");
  if (ROUTES.includes(kind)) rels.push("policies", "backends", "gateways");
  return rels;
}

export function relationInfos(kind: string): RelationInfo[] {
  return relationsFor(kind).map((name) => {
    const [title, target] = REL_TITLES[name];
    const columns = (REL_COLUMNS[name] ?? []).map(([key, t, type, priority]) => ({ key, title: t, type, priority: priority ?? 0 }));
    return create(RelationInfoSchema, { name, title, target: target ? kindRef(target) : undefined, columns });
  });
}
