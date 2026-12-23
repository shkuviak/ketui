// Link Relations of the mock (technical-specs §6.4): the objects a manifest names, and the policies
// attached to it, its Gateways or its backends. The Backend's rules, without label selectors
// and ListenerSets, which the mock world has none of (internal/kube/links.go).
import type { Obj, SpecRef, World } from "./world";

const POLICIES = {
  route: ["SecurityPolicy", "BackendTrafficPolicy"],
  gateway: ["SecurityPolicy", "BackendTrafficPolicy", "ClientTrafficPolicy"],
  backend: ["BackendTLSPolicy", "BackendTrafficPolicy"],
};

function named(w: World, from: Obj, refs: SpecRef[], kind: string): Obj[] {
  const found = refs.map((r) => w.find(r.kind ?? kind, r.namespace ?? from.ns, r.name));
  return [...new Set(found.filter((o): o is Obj => !!o))];
}

const uses = (kind: string) => (o: Obj): SpecRef[] => (o.pod?.volumes ?? o.wl?.template.volumes ?? []).filter((v) => v.kind === kind);
const clusterScoped = (name: string | undefined): SpecRef[] => (name ? [{ name, namespace: "" }] : []);

/** The Relations that follow names in a spec: the kind they name by default, and the references. */
const REFS: Record<string, { kind: string; refs: (o: Obj) => SpecRef[] }> = {
  node: { kind: "Node", refs: (o) => clusterScoped(o.pod?.node) },
  pv: { kind: "PersistentVolume", refs: (o) => clusterScoped(o.pvc?.volume) },
  configmaps: { kind: "ConfigMap", refs: uses("ConfigMap") },
  secrets: { kind: "Secret", refs: uses("Secret") },
  pvcs: { kind: "PersistentVolumeClaim", refs: uses("PersistentVolumeClaim") },
  gateways: { kind: "Gateway", refs: (o) => o.manifest?.spec.parentRefs ?? [] },
  backends: { kind: "Service", refs: (o) => (o.manifest?.spec.rules ?? []).flatMap((r) => r.backendRefs) },
  target: { kind: "", refs: (o) => (o.manifest?.spec.scaleTargetRef ? [o.manifest.spec.scaleTargetRef] : []) },
};

/** The objects that `from` names, for one of these Relations; [] for any other Relation. */
export function linkedTo(w: World, from: Obj, relation: string): Obj[] {
  const r = REFS[relation];
  return r ? named(w, from, r.refs(from), r.kind) : [];
}

/** The policies that affect a route, each with why. */
export function policiesOf(w: World, from: Obj): Map<Obj, string> {
  const out = new Map<Obj, string>();
  const collect = (target: Obj, label: string, kinds: string[]) => {
    for (const kind of kinds) {
      for (const p of w.ofKind(kind)) {
        const ref = p.ns === target.ns && p.manifest?.spec.targetRefs?.find((r) => r.kind === target.kind && r.name === target.name);
        if (!ref) continue;
        const via = ref.sectionName ? `${label} · listener ${ref.sectionName}` : label;
        out.set(p, out.has(p) ? `${out.get(p)}, ${via}` : via);
      }
    }
  };
  if (!from.manifest?.spec.rules) return out;
  collect(from, `this ${from.kind.toLowerCase()}`, POLICIES.route);
  for (const g of linkedTo(w, from, "gateways")) collect(g, `gateway/${g.name}`, POLICIES.gateway);
  for (const b of linkedTo(w, from, "backends")) collect(b, `${b.kind.toLowerCase()}/${b.name}`, POLICIES.backend);
  return out;
}
