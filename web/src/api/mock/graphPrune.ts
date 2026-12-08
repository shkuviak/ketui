import type { Graph, GraphEdge } from "../../gen/ketui/v1/types_pb";

const VOLUME_RELS = new Set(["configmaps", "secrets", "pvcs"]);
const VOLUME_KINDS = new Set(["ConfigMap", "Secret", "PersistentVolumeClaim"]);

/**
 * Removes edges that only repeat what a longer path already shows. Mirrors
 * internal/kube/graph_prune.go:
 *  - a "pods" edge A–P when P's direct owner is in the graph, is not A, and is owned by A;
 *  - a volume edge A–V from a non-Pod A when a Pod owned by A also links to V.
 */
export function pruneRedundantEdges(g: Graph): Graph {
  const sums = new Map(g.nodes.map((n) => [n.summary?.ref?.uid ?? "", n.summary]));
  const kindOf = (uid: string) => sums.get(uid)?.ref?.kind?.kind ?? "";
  const directOwner = (uid: string) => {
    const owners = sums.get(uid)?.owners ?? [];
    return (owners.find((o) => o.controller) ?? owners[0])?.uid ?? "";
  };
  const ownedBy = (uid: string, anc: string) => {
    const seen = new Set<string>();
    for (let cur = directOwner(uid); cur && !seen.has(cur); cur = directOwner(cur)) {
      if (cur === anc) return true;
      seen.add(cur);
      if (!sums.has(cur)) return false;
    }
    return false;
  };
  const podVolumes = new Map<string, string[]>();
  for (const e of g.edges) {
    if (!VOLUME_RELS.has(e.relation)) continue;
    const [pod, vol] = kindOf(e.fromUid) === "Pod" ? [e.fromUid, e.toUid] : kindOf(e.toUid) === "Pod" ? [e.toUid, e.fromUid] : ["", ""];
    if (pod) podVolumes.set(vol, [...(podVolumes.get(vol) ?? []), pod]);
  }
  const redundant = (e: GraphEdge) => {
    if (e.relation === "pods") {
      const [a, p] = kindOf(e.fromUid) === "Pod" ? [e.toUid, e.fromUid] : [e.fromUid, e.toUid];
      if (kindOf(p) !== "Pod") return false;
      const mid = directOwner(p);
      return !!mid && mid !== a && sums.has(mid) && ownedBy(mid, a);
    }
    if (VOLUME_RELS.has(e.relation)) {
      if (kindOf(e.fromUid) === "Pod" || kindOf(e.toUid) === "Pod") return false;
      const [a, v] = VOLUME_KINDS.has(kindOf(e.fromUid)) ? [e.toUid, e.fromUid] : [e.fromUid, e.toUid];
      return (podVolumes.get(v) ?? []).some((p) => ownedBy(p, a));
    }
    return false;
  };
  g.edges = g.edges.filter((e) => !redundant(e));
  return g;
}
