// Link Relations of the mock (technical-specs §6.4): the objects a Gateway API route names, and the
// policies attached to it, its Gateways or its backends. The Backend's rules, without label selectors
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

export function gatewaysOf(w: World, from: Obj): Obj[] {
  return named(w, from, from.gw?.spec.parentRefs ?? [], "Gateway");
}

export function backendsOf(w: World, from: Obj): Obj[] {
  return named(w, from, (from.gw?.spec.rules ?? []).flatMap((r) => r.backendRefs), "Service");
}

/** The policies that affect a route, each with why. */
export function policiesOf(w: World, from: Obj): Map<Obj, string> {
  const out = new Map<Obj, string>();
  const collect = (target: Obj, label: string, kinds: string[]) => {
    for (const kind of kinds) {
      for (const p of w.ofKind(kind)) {
        const ref = p.ns === target.ns && p.gw?.spec.targetRefs?.find((r) => r.kind === target.kind && r.name === target.name);
        if (!ref) continue;
        const via = ref.sectionName ? `${label} · listener ${ref.sectionName}` : label;
        out.set(p, out.has(p) ? `${out.get(p)}, ${via}` : via);
      }
    }
  };
  if (!from.gw?.spec.rules) return out;
  collect(from, `this ${from.kind.toLowerCase()}`, POLICIES.route);
  for (const g of gatewaysOf(w, from)) collect(g, `gateway/${g.name}`, POLICIES.gateway);
  for (const b of backendsOf(w, from)) collect(b, `${b.kind.toLowerCase()}/${b.name}`, POLICIES.backend);
  return out;
}
