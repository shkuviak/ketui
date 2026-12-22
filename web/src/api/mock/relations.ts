import { pruneRedundantEdges } from "./graphPrune";
// Relations (technical-specs §6.4) and graph BFS (§6.5) over the mock world.
import { create } from "@bufbuild/protobuf";
import { GraphSchema, type Graph } from "../../gen/ketui/v1/types_pb";
import { isNamespaced, isWorkload } from "./kinds";
import { backendsOf, gatewaysOf, policiesOf } from "./links";
import { summarize } from "./summary";
import type { Obj, VolKind, World } from "./world";

function matches(sel: Record<string, string>, labels: Record<string, string>): boolean {
  const keys = Object.keys(sel);
  return keys.length > 0 && keys.every((k) => labels[k] === sel[k]);
}

function podsOf(w: World, o: Obj): Obj[] {
  switch (o.kind) {
    case "Deployment":
    case "CronJob":
      return w.ownedBy(o.uid).flatMap((c) => w.ownedBy(c.uid).filter((p) => p.kind === "Pod"));
    case "ReplicaSet":
    case "StatefulSet":
    case "DaemonSet":
    case "Job":
      return w.ownedBy(o.uid).filter((p) => p.kind === "Pod");
    case "Service":
      return [...w.ofKind("Pod")].filter((p) => p.ns === o.ns && matches(o.svc!.selector, p.labels));
    case "Node":
      return [...w.ofKind("Pod")].filter((p) => p.pod!.node === o.name);
    case "ConfigMap":
    case "Secret":
    case "PersistentVolumeClaim":
      return [...w.ofKind("Pod")].filter((p) => p.pod!.volumes.some((v) => v.kind === o.kind && v.name === o.name && (v.namespace ?? p.ns) === o.ns));
  }
  return [];
}

function volumesOf(w: World, o: Obj, kind: VolKind): Obj[] {
  const vols =
    o.kind === "Pod" ? o.pod!.volumes.map((v) => ({ ...v, namespace: v.namespace ?? o.ns }))
    : isWorkload(o.kind) && o.wl ? [...o.wl.template.volumes, ...podsOf(w, o).flatMap((p) => p.pod!.volumes)].map((v) => ({ ...v, namespace: v.namespace ?? o.ns }))
    : [];
  const out = new Map<string, Obj>();
  for (const v of vols) {
    if (v.kind !== kind) continue;
    const t = w.find(kind, v.namespace, v.name);
    if (t) out.set(t.uid, t);
  }
  return [...out.values()];
}

/** Evaluate one relation from `from`. Returns [] for relations that don't apply. */
export function related(w: World, from: Obj, relation: string): Obj[] {
  switch (relation) {
    case "owner":
      return from.owners.map((o) => w.get(o.uid)).filter((x): x is Obj => !!x);
    case "owned":
      return w.ownedBy(from.uid).filter((o) => o.kind !== "Event");
    case "events":
      return w.eventsOf(from.uid);
    case "pods":
      return podsOf(w, from);
    case "node": {
      if (from.kind !== "Pod" || !from.pod!.node) return [];
      const n = w.find("Node", "", from.pod!.node);
      return n ? [n] : [];
    }
    case "services":
      if (from.kind !== "Pod") return [];
      return [...w.ofKind("Service")].filter((s) => s.ns === from.ns && matches(s.svc!.selector, from.labels));
    case "configmaps":
      return volumesOf(w, from, "ConfigMap");
    case "secrets":
      return volumesOf(w, from, "Secret");
    case "pvcs":
      return volumesOf(w, from, "PersistentVolumeClaim");
    case "pv": {
      if (from.kind !== "PersistentVolumeClaim" || !from.pvc!.volume) return [];
      const pv = w.find("PersistentVolume", "", from.pvc!.volume);
      return pv ? [pv] : [];
    }
    case "policies":
      return [...policiesOf(w, from).keys()];
    case "backends":
      return backendsOf(w, from);
    case "gateways":
      return gatewaysOf(w, from);
  }
  return [];
}

/** What a Relation says about its members (`RelationInfo.columns`): field values by uid. */
export function relationFields(w: World, from: Obj, relation: string): Map<string, Record<string, string>> {
  if (relation !== "policies") return new Map();
  return new Map([...policiesOf(w, from)].map(([o, via]) => [o.uid, { via }]));
}

// ---------- graph ----------

const GRAPH_RELATIONS = ["owner", "owned", "pods", "services", "node", "configmaps", "secrets", "pvcs", "pv"];

/** Canonical edge direction so A→B and B→A of the same link collapse. */
function canonical(from: Obj, to: Obj, relation: string): [string, string, string] {
  switch (relation) {
    case "owner":
      return [to.uid, from.uid, "owned"];
    case "pods":
      if (from.kind === "Node") return [to.uid, from.uid, "node"];
      if (from.kind === "ConfigMap") return [to.uid, from.uid, "configmaps"];
      if (from.kind === "Secret") return [to.uid, from.uid, "secrets"];
      if (from.kind === "PersistentVolumeClaim") return [to.uid, from.uid, "pvcs"];
      return [from.uid, to.uid, "pods"];
    case "services":
      return [to.uid, from.uid, "pods"];
  }
  return [from.uid, to.uid, relation];
}

export function buildGraph(w: World, root: Obj, depth: number, namespaces: string[]): Graph {
  const scope = new Set(namespaces);
  const depthOf = new Map<string, number>([[root.uid, 0]]);
  const order: Obj[] = [root];
  const edges = new Map<string, [string, string, string]>();
  for (let i = 0; i < order.length && order.length < 300; i++) {
    const cur = order[i];
    const d = depthOf.get(cur.uid)!;
    if (d >= depth) continue;
    for (const rel of GRAPH_RELATIONS) {
      for (const t of related(w, cur, rel)) {
        if (!depthOf.has(t.uid)) {
          if (order.length >= 300) break;
          depthOf.set(t.uid, d + 1);
          order.push(t);
        }
        const e = canonical(cur, t, rel);
        edges.set(e.join("|"), e);
      }
    }
  }
  return pruneRedundantEdges(create(GraphSchema, {
    rootUid: root.uid,
    nodes: order.map((o) => ({
      summary: summarize(w, o),
      outOfScope: scope.size > 0 && isNamespaced(o.kind) && !scope.has(o.ns),
      depth: depthOf.get(o.uid)!,
    })),
    edges: [...edges.values()].map(([fromUid, toUid, relation]) => ({ fromUid, toUid, relation })),
  }));
}
